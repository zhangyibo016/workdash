#!/usr/bin/env node
/**
 * services/dingtalk-digest/index.js — the DingTalk → GBrain digest compiler.
 *
 * Pipeline per (conversation × day) window:
 *   Postgres messages → attachment enrichment → chunked LLM scoring
 *   (attention / memory / authority with people+groups priors) → day digest
 *   page → tasks mirrors + person timeline blocks → gbrain sync trigger.
 *
 * Raw messages never leave Postgres; only compiled, evidence-linked digests
 * enter the vault and the brain. State is per window (dingtalk_digest_windows)
 * so a partial window retries alone (plan §窗口状态机).
 *
 * Modes:
 *   node index.js                 — loop mode (compose scheduler)
 *   node index.js --once          — single incremental cycle
 *   node index.js --date 2026-12-05[,2026-12-06] — recompile day(s)
 *   node index.js --replay --from 2026-09-21 --to 2026-12-15
 *                                 — retroactive replay (no tasks mirrors)
 *   + --staging                   — write to the staging dir, touch no vault
 *   + --dry-run                   — compile & print, write nothing
 */

import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'module';
import { Pool } from 'pg';

const require = createRequire(import.meta.url);
// gray-matter comes from the app image's node_modules (same as bridge's pg).

import { llmJson, resolveTarget } from './llm.js';
import { EntityIndex } from './entities.js';
import { dirtyWindows, windowMessages, chunkMessages, renderMessages } from './windows.js';
import { enrichWindow } from './enrich.js';
import { renderDayPage, mirrorTasks, writeTimelineBlocks, digestPath } from './render.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('[digest] DATABASE_URL is required');
  process.exit(1);
}
const VAULT_DIR = process.env.DIGEST_VAULT_DIR || '/vault';
const STAGING_DIR =
  process.env.DIGEST_STAGING_DIR ||
  path.join(process.env.HOME || '/tmp', 'workdash', 'dingtalk-digest-staging');
const INTERVAL_S = Math.max(60, parseInt(process.env.DIGEST_INTERVAL_S || '1800', 10));
const SYNC_HOOK_URL = process.env.GBRAIN_SYNC_HOOK_URL || '';
const MAX_WINDOWS_PER_CYCLE = Math.max(1, parseInt(process.env.DIGEST_MAX_WINDOWS_PER_CYCLE || '40', 10));
const REPLAY_DAYS_PER_CYCLE = Math.max(1, parseInt(process.env.DIGEST_REPLAY_DAYS_PER_CYCLE || '3', 10));

const pool = new Pool({ connectionString: DATABASE_URL });

// ---- CLI ----------------------------------------------------------------

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const argVal = (name) => {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};
const MODE = {
  dryRun: flags.has('--dry-run'),
  staging: flags.has('--staging'),
  replay: flags.has('--replay'),
  once: flags.has('--once') || flags.has('--date') || flags.has('--from') || process.env.DIGEST_ONCE === '1',
  loop: !flags.has('--once') && !flags.has('--date') && !flags.has('--from'),
};
const DATES = (argVal('--date') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const REPLAY_FROM = argVal('--from');
const REPLAY_TO = argVal('--to') || new Date().toISOString().slice(0, 10);

function outDir() {
  return MODE.staging ? STAGING_DIR : path.join(VAULT_DIR, 'digests', 'dingtalk');
}

function triggerSync(reason) {
  if (MODE.staging || MODE.dryRun || !SYNC_HOOK_URL) return;
  fetch(SYNC_HOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
    signal: AbortSignal.timeout(3000),
  }).catch((err) => console.warn('[digest] sync trigger failed (non-fatal):', err.message));
}

// ---- LLM prompt ---------------------------------------------------------

const SYSTEM_PROMPT = `你是注意力索引引擎。输入是一个钉钉会话在某一天的对话窗口（可能附带老师发的文件正文）。为窗口输出值得注意的条目，严格输出 JSON：
{"items":[{"category":"...","summary":"...","sender":"...","message_ids":["..."],"attention":0.0,"memory":0.0,"authority":"low|medium|high","due":null,"owner":null}],"note":"..."}

评分维度（三者独立，指南 §12–14）：
- attention（0–1）：现在需要多注意。截止时间、日程变更、需要行动 → 高；闲聊 → 不输出。
- memory（0–1）：之后还有用吗。老师反馈/作业要求/课程讲解/项目决定 → 高；"明天带尺子" → 低。
- authority（low/medium/high）：就该话题该来源多可信。老师对其学科、班主任对班级事务 = high；同学转述 = low（并在 summary 里标"待核实"）。

category 只能是：action_required | change | teacher_feedback | project_decision | open_loop | knowledge。
规则：
- 每条消息行以 [msg...] 开头，那是该消息的 message_id：summary 涉及哪些消息，message_ids 就逐字引用那些 id（可多个）。绝不编造 id。
- 以对话窗口为单位理解，不逐条孤立分析；"好的/收到/谢谢"不输出。
- 附件正文是高价值内容：若附件含作业要求/讲义要点，为它单独输出条目并引用相关 message_ids。
- message_ids 只能从输入给出的 id 里选，绝不编造。
- 没有值得注意的内容时输出 {"items":[],"note":"..."}。
- summary 精炼、可独立阅读，包含具体事实（科目/日期/要求），不写泛泛的"讨论了进展"。`;

function buildUserPrompt({ windowInfo, messageIds, windowText, priors, attachmentsNote }) {
  return [
    `会话：${windowInfo.title}（类型 ${windowInfo.convType}）`,
    `日期：${windowInfo.day}`,
    `发送者与群组的先验（来自 GBrain 实体页）：
- 发送者先验：${JSON.stringify(priors.people)}
- 群组先验：${JSON.stringify(priors.group)}`,
    attachmentsNote,
    `本窗口消息（[msg...] 为该消息 id，供 message_ids 引用）：
${windowText}`,
    `可用 message_ids：${messageIds.join(', ')}`,
  ].join('\n\n');
}

// ---- window compile ------------------------------------------------------

async function markWindow(client, win, patch) {
  await client.query(
    `
    INSERT INTO dingtalk_digest_windows (conversation_id, day, status, digest_page, message_count, attempts, last_error, compiled_at)
    VALUES ($1, $2::date, $3, $4, $5, $6, $7, CASE WHEN $3 IN ('ok','empty') THEN NOW() ELSE NULL END)
    ON CONFLICT (conversation_id, day) DO UPDATE SET
      status = EXCLUDED.status,
      digest_page = EXCLUDED.digest_page,
      message_count = EXCLUDED.message_count,
      attempts = dingtalk_digest_windows.attempts + 1,
      last_error = EXCLUDED.last_error,
      compiled_at = CASE WHEN EXCLUDED.status IN ('ok','empty') THEN NOW() ELSE dingtalk_digest_windows.compiled_at END
  `,
    [win.conversationId, win.day, patch.status, patch.digestPage || null, patch.messageCount || 0, 1, patch.lastError || null],
  );
}

// ---- deterministic zero-content gate -------------------------------------
// 零内容窗口直接判 empty，不调 LLM（2026-12-15）。仅当窗口内**全部**消息
// 都是无语义内容（纯应答白名单 / 语音通话类系统消息）时才短路——含任何
// 图片/文件/链接/正常文本的窗口一律照常走 LLM，宁多花一次调用不漏事。

const TRIVIAL_TEXTS = new Set([
  '好的', '好', '好嘞', '好哒', '收到', '谢谢', '感谢', '嗯', '嗯嗯', '嗯呐', '嗯嗯好的',
  'ok', 'okay', 'okk', '行', '行的', '可以', '哦', '噢', '噢噢', '对', '是的', '是的呢',
  '没', '没事', '不用', '不用了', '拜拜', '晚安', '早', '早上好', '下午好', '晚上好',
  '辛苦了', '666', '+1', '同', '哈哈', '哈哈哈哈', '哈哈哈哈哈',
]);
// 无正文的系统类消息类型（内容只是"[语音通话] 通话时长 x"这类记录）。
const TRIVIAL_TYPES = new Set(['voiceCall', 'videoCall']);

function normalizedText(content) {
  return String(content || '')
    .toLowerCase()
    // strip emoji/symbols/punctuation/whitespace so "好的！" "好~" normalize
    .replace(/[\p{P}\p{S}\p{Z}\p{C}]/gu, '')
    .trim();
}

function isTrivialMessage(m) {
  if (m.message_type === 'text') return TRIVIAL_TEXTS.has(normalizedText(m.content));
  return TRIVIAL_TYPES.has(m.message_type); // image/file/link 等不在内——可能重要
}

function isZeroContentWindow(messages) {
  return messages.every(isTrivialMessage);
}

async function compileWindow(win, entities) {
  const messages = await windowMessages(pool, win.conversationId, win.day);
  if (!messages.length) return { status: 'empty', items: [] };

  // Identity & group priors from vault entity pages.
  const peopleSeen = new Map();
  for (const m of messages.slice(0, 50)) {
    const prior = entities.person({ openId: m.sender_open_dingtalk_id, name: m.sender_name });
    if (prior.slug && !peopleSeen.has(prior.slug)) peopleSeen.set(prior.slug, prior);
  }
  const groupPrior = entities.group({ cid: win.openConversationId, title: win.title });

  // Social groups excluded from compilation (user-confirmed in groups/ pages).
  if (groupPrior.syncExclude) return { status: 'empty', items: [], excluded: true };

  // Machine gate: a window made up entirely of ACKs/call records can never
  // produce items — skip the LLM call entirely (rule #2, deterministic empty).
  if (isZeroContentWindow(messages)) {
    return { status: 'empty', items: [], emptyReason: '零内容（纯应答/通话记录），机器判定' };
  }

  const enriched = await enrichWindow(messages, win);
  const messageIds = messages.map((m) => m.open_message_id);
  const chunks = chunkMessages(messages);
  const items = [];
  let llmError = null;

  for (let i = 0; i < chunks.length; i++) {
    const windowText = renderMessages(chunks[i]);
    const idsHere = chunks[i].map((m) => m.open_message_id);
    const attachmentsNote = enriched.extraContext
      ? `本窗口附件正文（老师发的文件，已提取）：\n${enriched.extraContext}`
      : '本窗口无附件。';
    const priors = {
      people: [...peopleSeen.values()].map((p) => ({ name: p.name, slug: p.slug, attention: p.attention, authority: p.authority, confirmed: p.confirmed })),
      group: { name: groupPrior.name, slug: groupPrior.slug, attention: groupPrior.attention, authority: groupPrior.authority, group_role: groupPrior.groupRole },
    };
    const res = await llmJson(SYSTEM_PROMPT, buildUserPrompt({
      windowInfo: win,
      messageIds: idsHere,
      windowText,
      priors,
      attachmentsNote,
    }));
    if (!res.ok) {
      llmError = res.error;
      break;
    }
    for (const item of res.data?.items || []) {
      if (!item?.summary) continue;
      if (!SECTION_OK.has(item.category)) item.category = 'knowledge';
      // Anti-hallucination: drop ids not present in this chunk.
      const idSet = new Set(idsHere);
      item.messageIds = (item.message_ids || item.messageIds || []).filter((id) => idSet.has(id));
      item.group = win.title;
      item.cid = win.openConversationId;
      item.groupSlug = groupPrior.slug;
      // Resolve sender to a person page slug for evidence links.
      const senderPrior = entities.person({ name: item.sender });
      item.senderSlug = senderPrior.slug;
      // Authority floor: a confirmed teacher prior cannot be scored low.
      if (senderPrior.confirmed && item.authority === 'low' && senderPrior.attention >= 0.8) {
        item.authority = 'medium';
      }
      item.attachments = enriched.attachments.filter((a) =>
        (item.messageIds || []).includes(a.messageId),
      );
      item.partial = enriched.attachments.some((a) => a.attachment === 'partial');
      items.push(item);
    }
  }

  if (llmError) return { status: 'partial', items: [], error: llmError };
  return { status: items.length ? 'ok' : 'empty', items };
}

const SECTION_OK = new Set(['action_required', 'change', 'teacher_feedback', 'project_decision', 'open_loop', 'knowledge']);

// ---- day compile ---------------------------------------------------------

async function compileDay(day, windows, entities, client) {
  const dayItems = [];
  const doneWindows = [];
  for (const win of windows) {
    // Group prior once per window (used for exclusion + digest link).
    const groupPrior = entities.group({ cid: win.openConversationId, title: win.title });
    win._groupSlug = groupPrior.slug;
    let result;
    try {
      result = await compileWindow(win, entities);
    } catch (error) {
      result = { status: 'partial', items: [], error: error?.message || String(error) };
    }
    const excluded = result.excluded === true;
    if (!MODE.staging && !MODE.dryRun) {
      await markWindow(client, win, {
        status: result.status,
        digestPage: excluded || result.status === 'empty' ? null : digestPath(day),
        messageCount: win.messageCount,
        lastError: result.error || null,
      });
    }
    console.log(
      `[digest] ${day} 「${win.title}」 ${win.messageCount} 条 → ${excluded ? '社交排除' : result.status}` +
        (result.emptyReason ? `（${result.emptyReason}）` : '') +
        (result.error ? `（${result.error}）` : ''),
    );
    if (!excluded) {
      dayItems.push(...result.items);
      doneWindows.push(win);
    }
  }
  if (!doneWindows.length) return [];

  const generated = new Date().toISOString();
  const page = renderDayPage({ day, items: dayItems, windows: doneWindows, generated });

  if (MODE.dryRun) {
    console.log(`[digest] --dry-run: ${digestPath(day)} 内容预览（前 60 行）：`);
    console.log(page.split('\n').slice(0, 60).join('\n'));
    return dayItems;
  }

  if (MODE.staging) {
    mkdirSync(STAGING_DIR, { recursive: true });
    const abs = path.join(STAGING_DIR, `${day}.md`);
    writeFileSync(abs, page);
    console.log(`[digest] staging → ${abs}（${dayItems.length} 条）`);
    return dayItems;
  }

  // Real vault writes: digest page + tasks mirrors (not in replay) + timeline.
  const abs = path.join(VAULT_DIR, digestPath(day));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, page);
  console.log(`[digest] vault → ${digestPath(day)}（${dayItems.length} 条）`);

  if (!MODE.replay) {
    const tasks = mirrorTasks({ day, items: dayItems, vaultDir: VAULT_DIR });
    if (tasks.length) console.log(`[digest] tasks 镜像 → ${tasks.length} 页`);
  }
  const people = writeTimelineBlocks({ day, items: dayItems, vaultDir: VAULT_DIR });
  if (people.length) console.log(`[digest] 人物页 timeline → ${people.join(', ')}`);

  return dayItems;
}

// ---- cycle ---------------------------------------------------------------

function shanghaiToday() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  return fmt.format(new Date());
}

async function runCycle() {
  if (!resolveTarget()) {
    console.error('[digest] 模型未配置（控制台 digest 槽位），本轮跳过');
    return;
  }
  const entities = new EntityIndex(VAULT_DIR).load();
  const client = await pool.connect();
  try {
    let days;
    if (DATES.length) {
      days = DATES;
    } else if (MODE.replay) {
      // Replay walks the range oldest→newest in bounded batches.
      // Replay walks the range oldest→newest in bounded batches, skipping
      // fully-compiled days (otherwise every batch re-selects the same head).
      const { rows } = await client.query(
        `SELECT days.day FROM (
           SELECT DISTINCT m.created_at::date::text AS day
           FROM dingtalk_messages m
           WHERE m.created_at::date BETWEEN $1::date AND $2::date
         ) days
         LEFT JOIN (
           SELECT s.day, COUNT(*) AS total,
                  COUNT(*) FILTER (WHERE s.status IN ('ok','empty')) AS done
           FROM dingtalk_digest_windows s GROUP BY s.day
         ) st ON st.day::text = days.day
         WHERE COALESCE(st.done, 0) < COALESCE(st.total, 0) OR st.day IS NULL
         ORDER BY days.day`,
        [REPLAY_FROM, REPLAY_TO],
      );
      days = rows.map((r) => r.day).slice(0, REPLAY_DAYS_PER_CYCLE);
      if (!days.length) {
        console.log('[digest] 回放区间已全部编译完成');
        return;
      }
      console.log(`[digest] 回放批次：${days[0]} … ${days[days.length - 1]}`);
    } else {
      days = null; // incremental: discover dirty windows directly
    }

    const onlyDays = days || [];
    let windows = await dirtyWindows(pool, onlyDays, {
      // Incremental runs compile from DIGEST_INCREMENTAL_FROM (default: today);
      // history belongs to the explicit replay.
      minDay: MODE.replay || DATES.length ? null : (process.env.DIGEST_INCREMENTAL_FROM || shanghaiToday()),
    });
    if (!MODE.replay && !DATES.length) {
      windows = windows.slice(0, MAX_WINDOWS_PER_CYCLE);
    }
    if (!windows.length) {
      console.log('[digest] 无待编译窗口');
      return;
    }
    console.log(`[digest] 本轮 ${windows.length} 个窗口`);

    // Group windows by day so a day page is rendered once per day.
    const byDay = new Map();
    for (const w of windows) {
      if (!byDay.has(w.day)) byDay.set(w.day, []);
      byDay.get(w.day).push(w);
    }

    let wrote = false;
    for (const [day, dayWindows] of byDay) {
      const items = await compileDay(day, dayWindows, entities, client);
      if (!MODE.dryRun) wrote = true;
      console.log(`[digest] ${day} 汇总：${items.length} 条`);
    }
    if (wrote) triggerSync('dingtalk-digest');
  } finally {
    client.release();
  }
}

function dayRange(from, to) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end && out.length < 400) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

async function main() {
  console.log(
    `[digest] starting (vault=${MODE.staging ? STAGING_DIR : VAULT_DIR}` +
      ` mode=${MODE.replay ? 'replay' : MODE.dryRun ? 'dry-run' : MODE.staging ? 'staging' : 'normal'}` +
      ` llm=${resolveTarget()?.model || 'NOT-CONFIGURED'})`,
  );
  if (REPLAY_FROM) {
    // Validate replay range once.
    const range = dayRange(REPLAY_FROM, REPLAY_TO);
    if (!range.length) {
      console.error('[digest] --from/--to 无效');
      process.exit(1);
    }
  }
  do {
    const started = Date.now();
    try {
      await runCycle();
    } catch (error) {
      console.error('[digest] cycle failed:', error?.message || error);
    }
    console.log(`[digest] cycle done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    if (MODE.loop && !MODE.dryRun) {
      await new Promise((r) => setTimeout(r, INTERVAL_S * 1000));
    }
  } while (MODE.loop);
  await pool.end();
}

process.on('SIGINT', async () => {
  await pool.end();
  process.exit(0);
});
process.on('SIGTERM', async () => {
  await pool.end();
  process.exit(0);
});

main().catch(async (err) => {
  console.error('[digest] Fatal:', err);
  await pool.end();
  process.exit(1);
});
