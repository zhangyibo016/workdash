#!/usr/bin/env node
/**
 * DingTalk 听记 (AI minutes) → WorkDash meeting notes.
 *
 * A 听记 already carries what the upload pipeline spends money to obtain:
 * a full verbatim transcript, an AI summary, keywords and action items. So this
 * importer skips transcode/ASR/clean/format entirely and renders the artifacts
 * into the vault's meeting-note format. `lib/indexer.js` watches the vault and
 * turns the file into `notes` + `meetings` rows, which is what /meetings and
 * MeetingDrawer read — the same way a pipeline-generated note arrives.
 *
 * Provenance lives in frontmatter we own (`source_id`, `source_hash`), so a
 * re-run never duplicates or clobbers a note. Manual edits are safe by default:
 * DINGTALK_MINUTES_UPDATE_MODE=skip keeps whatever is on disk; `overwrite`
 * rewrites only when the DingTalk side actually changed.
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const DWS_PATH = process.env.DWS_PATH || 'dws';
const VAULT_DIR = process.env.DINGTALK_MINUTES_VAULT_DIR || '/vault';
const SUBDIR = process.env.DINGTALK_MINUTES_SUBDIR || 'meetings/dingtalk';
const INTERVAL_S = Math.max(
  60,
  parseInt(process.env.DINGTALK_MINUTES_INTERVAL_S || '1800', 10),
);
const MAX_PER_CYCLE = Math.max(
  1,
  parseInt(process.env.DINGTALK_MINUTES_MAX_PER_CYCLE || '10', 10),
);
const INCLUDE_TRANSCRIPT =
  process.env.DINGTALK_MINUTES_INCLUDE_TRANSCRIPT !== '0';
const UPDATE_MODE = ['skip', 'overwrite'].includes(
  process.env.DINGTALK_MINUTES_UPDATE_MODE,
)
  ? process.env.DINGTALK_MINUTES_UPDATE_MODE
  : 'skip';
const DRY_RUN = process.env.DINGTALK_MINUTES_DRY_RUN === '1';
const LIST_SOURCE = process.env.DINGTALK_MINUTES_LIST || 'all'; // all|mine|shared
// Mirrors lib/domain.js so an imported note passes the same type validation as
// a generated one when someone edits it in the drawer.
const MEETING_TYPES = (
  process.env.MEETING_TYPES ||
  'General, 1:1, Team, Client, Interview, Review, Other'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const DEFAULT_TYPE =
  MEETING_TYPES.includes(process.env.DINGTALK_MINUTES_DEFAULT_TYPE) ?
    process.env.DINGTALK_MINUTES_DEFAULT_TYPE
  : (MEETING_TYPES.includes(process.env.DEFAULT_MEETING_TYPE) ?
      process.env.DEFAULT_MEETING_TYPE
    : (MEETING_TYPES[0] || 'General'));
const CALL_TYPE = MEETING_TYPES.includes(process.env.DINGTALK_MINUTES_CALL_TYPE) ?
  process.env.DINGTALK_MINUTES_CALL_TYPE
  : '1:1';
const GBRAIN_HOOK_URL = process.env.GBRAIN_SYNC_HOOK_URL || '';

const TARGET_DIR = path.join(VAULT_DIR, SUBDIR);

function log(...args) {
  console.log(`[minutes]`, ...args);
}

/** `+detail` prints a JSON bundle even when it exits non-zero, and the useful
 *  part is the per-artifact failure list — keep it to one line. */
function dwsErrorSummary(result) {
  for (const raw of [result.stdout, result.stderr]) {
    const text = String(raw || '').trim();
    if (!text) continue;
    try {
      const parsed = JSON.parse(text.slice(text.indexOf('{')));
      const failures = parsed?.error?.details?.failures || parsed?.failures;
      if (Array.isArray(failures) && failures.length) {
        return failures
          .map(
            (f) =>
              `${f.artifact || '?'}: ${String(f.error || '')
                .replace(/\s+/g, ' ')
                .slice(0, 80)}`,
          )
          .join(' | ');
      }
      const message = parsed?.error?.message || parsed?.message;
      if (message) return String(message).replace(/\s+/g, ' ').slice(0, 160);
    } catch {
      // not JSON — fall through and try the other stream
    }
  }
  return String(result.stderr || result.stdout || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function runDws(args, timeoutMs = 180000) {
  const result = spawnSync(DWS_PATH, [...args, '--format', 'json'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 200 * 1024 * 1024,
  });
  if (result.error) {
    log(`dws spawn failed: ${result.error.message}`);
    return null;
  }
  if (result.status !== 0) {
    log(`dws ${args.slice(0, 2).join(' ')} exited ${result.status}: ${dwsErrorSummary(result)}`);
    return null;
  }
  try {
    return JSON.parse(result.stdout);
  } catch (e) {
    log(`dws output not JSON: ${e.message}`);
    return null;
  }
}

/** Asia/Shanghai wall clock with explicit offset — YAML parses it to a Date and
 *  the app renders a clock time from meetingDate. Never relies on container TZ. */
function shanghaiIso(ms) {
  if (!ms) return null;
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(ms))) p[type] = value;
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+08:00`;
}

function datePart(ms) {
  return shanghaiIso(ms)?.slice(0, 10) || '0000-00-00';
}

function clock(ms) {
  if (ms == null) return '00:00';
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** DingTalk titles carry their own date (`10-10 …`, `…_0917`); the note filename
 *  already has the real date, so drop the redundant prefix/suffix. */
function cleanTitle(raw) {
  let t = String(raw || '').trim();
  t = t.replace(/^\s*\d{1,2}[-/]\d{1,2}\s*/, '');
  t = t.replace(/[_\s]\d{4}\s*$/, '');
  t = t.replace(/\s{2,}/g, ' ').trim();
  return t || '未命名听记';
}

function safeName(raw) {
  return String(raw)
    .replace(/[/\\:*?"<>|]/g, ' ')
    .replace(/[\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120);
}

// `与叶沁颖的语音通话_0915` → 叶沁颖, and the recording is a 1:1 call.
function attendeeFromTitle(title) {
  const m = String(title || '').match(
    /与\s*([^的\n]{1,24}?)\s*的(?:语音|视频|电话)?通话/,
  );
  return m ? m[1].trim() : null;
}

function isCallTitle(title) {
  return /(?:语音|视频|电话)?通话/.test(String(title || ''));
}

function classifyType(title) {
  return isCallTitle(title) ? CALL_TYPE : DEFAULT_TYPE;
}

// Canonical WorkDash/GBrain meeting taxonomy. The DingTalk importer bypasses
// the recording pipeline, so it must write the same fields at import time or
// the note falls out of the graph until a later cleanup pass.
function meetingKindFromTitle(title) {
  const text = String(title || '').toLowerCase();
  if (/(讲座|分享会|lecture|talk|seminar|sharing)/.test(text)) return '讲座';
  if (/(会议|讨论|复盘|同步|规划|review|sync|planning|briefing|standup)/.test(text)) {
    return '任务会议';
  }
  return '其他';
}

function categoryFromTitle(title) {
  const text = String(title || '').toLowerCase();
  if (/win time|社团|cca/.test(text)) return 'CCA';
  if (/督导|tutoring|tutorial/.test(text)) return '课后辅导';
  if (/班会|班级|英语班|栖云/.test(text)) return '班级事务';
  if (/升学|未来规划|college|career/.test(text)) return '升学指导';
  if (/寄宿|晚自习|宿舍/.test(text)) return '生活管理';
  return '其他';
}

function speakerName(paragraph) {
  const display = paragraph?.speakerDisplay?.nickName;
  return String(display || paragraph?.nickName || '发言人').trim();
}

function uniq(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const v = String(value ?? '').trim();
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

// `todos.actions` arrives as JSON-encoded strings ({"mark":[],"value":"…"}),
// `dingtalkTodoList` as objects with a title. Read both, prefer the list.
function actionItems(todosResult) {
  const items = [];
  for (const todo of todosResult?.dingtalkTodoList || []) {
    if (todo?.title) items.push(todo.title);
  }
  for (const action of todosResult?.actions || []) {
    if (typeof action === 'string') {
      try {
        const parsed = JSON.parse(action);
        if (parsed?.value) items.push(parsed.value);
      } catch {
        items.push(action);
      }
    } else if (action?.value) {
      items.push(action.value);
    }
  }
  return uniq(items);
}

// The summary's own agenda count is authoritative (`**议题数**: 3 | …`); fall
// back to counting the numbered topic lines.
function digestFromSummary(summary) {
  const text = String(summary || '');
  const declared = text.match(/\*\*议题数\*\*\s*[:：]\s*(\d+)/);
  const topics = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*\d+\.\s+\*\*([^*]+)\*\*\s*$/);
    if (m) topics.push(m[1].trim());
  }
  const limit = declared ? Number(declared[1]) : topics.length;
  const picked = topics.slice(0, limit > 0 ? limit : topics.length);
  if (picked.length) {
    const head = picked.slice(0, 4).join(' / ');
    return `共 ${picked.length} 个议题：${head}${picked.length > 4 ? ' 等' : ''}`;
  }
  if (declared) return `共 ${declared[1]} 个议题`;
  const first = text
    .split('\n')
    .map((l) => l.replace(/^[#>*\s-]+/, '').trim())
    .filter(Boolean)[0];
  return first ? first.slice(0, 160) : '';
}

// YAML-safe flow sequence: JSON strings are valid YAML double-quoted scalars.
function ylist(values) {
  const list = uniq(values);
  return list.length ? `[${list.map((v) => JSON.stringify(String(v))).join(', ')}]` : '[]';
}

function yscalar(value) {
  return JSON.stringify(String(value ?? ''));
}

function renderTranscript(paragraphs) {
  const blocks = [];
  for (const p of paragraphs) {
    const text = String(p.paragraph || '').trim();
    if (!text) continue;
    blocks.push(`**${speakerName(p)}** · ${clock(p.startTime)}\n\n${text}`);
  }
  return blocks.join('\n\n');
}

function buildNote(detail, listed, { transcriptAvailable = true } = {}) {
  const basic = detail.basic?.result || {};
  const summaryText = String(detail.summary?.result?.fullSummary || '').trim();
  const keywords = Array.isArray(detail.keywords?.result?.keywords) ?
    detail.keywords.result.keywords
    : [];
  const todos = actionItems(detail.todos?.result);
  const paragraphs = Array.isArray(detail.transcript?.paragraphList) ?
    detail.transcript.paragraphList
    : [];
  const speakers = uniq(paragraphs.map(speakerName));

  const rawTitle = basic.title || listed.title || '未命名听记';
  const title = cleanTitle(rawTitle);
  const startMs = basic.startTime || listed.startTime || null;
  const endMs = basic.endTime || null;
  const durationMin = basic.duration ?
    Math.max(1, Math.round(basic.duration / 60000))
    : null;
  const meetingType = classifyType(rawTitle);
  const attendee = attendeeFromTitle(rawTitle);
  const digest = digestFromSummary(summaryText);

  const body = [];
  body.push(`# ${datePart(startMs)} - ${meetingType} - ${title}`, '');
  const sourceUrl = basic.url || listed.url || '';
  body.push(
    `> 来源：钉钉 AI 听记${sourceUrl ? `（[打开原文](${sourceUrl})）` : ''}` +
      `${durationMin ? ` · 时长 ${durationMin} 分钟` : ''}` +
      `${paragraphs.length ? ` · 逐字稿 ${paragraphs.length} 段` : ''}`,
    '',
  );

  if (summaryText) {
    body.push(summaryText, '');
  } else {
    body.push('_（钉钉侧尚无摘要产物）_', '');
  }

  if (keywords.length) {
    body.push('## 关键词', '');
    body.push(keywords.map((k) => `- ${k}`).join('\n'), '');
  }

  if (todos.length) {
    body.push('## 待办', '');
    body.push(todos.map((t) => `- [ ] ${t}`).join('\n'), '');
  }

  body.push('## Attendees', '');
  body.push(
    attendee ? `- ${attendee}` : '- （钉钉未标注发言人身份）',
    '',
  );

  if (INCLUDE_TRANSCRIPT && paragraphs.length) {
    body.push('## Transcript', '');
    body.push('<!-- 钉钉听记逐字稿，按发言人分段并标注相对时间 -->');
    body.push(renderTranscript(paragraphs), '');
  } else if (!transcriptAvailable) {
    // Keep the heading: the meeting-note shape stays uniform, and a reader
    // learns why the record is missing instead of wondering whether it exists.
    body.push('## Transcript', '', '_（钉钉未返回逐字稿，短通话通常不保留）_', '');
  }

  // Change detection covers everything we render from the source, so a speaker
  // rename or a re-generated summary on the DingTalk side shows up here.
  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        basic,
        summaryText,
        keywords,
        todos,
        paragraphs: paragraphs.map((p) => [
          speakerName(p),
          p.startTime,
          p.paragraph,
        ]),
      }),
    )
    .digest('hex');

  const tags = ['type/meeting', 'source/dingtalk-tingji', ...keywords];
  const frontmatter = [
    '---',
    'type: meeting',
    `category: ${yscalar(categoryFromTitle(rawTitle))}`,
    `meeting_kind: ${yscalar(meetingKindFromTitle(rawTitle))}`,
    'taxonomy_version: 1',
    `Subtype: ${yscalar(meetingType)}`,
    `Date: ${yscalar(shanghaiIso(startMs) || datePart(startMs))}`,
    `Attendees: ${ylist(attendee ? [`[[${attendee}]]`] : [])}`,
    `attendees: ${ylist(attendee ? [`[[${attendee}]]`] : [])}`,
    'Project: ""',
    'Area: ""',
    `Action Items: ${ylist(todos)}`,
    `Decisions: ${yscalar('')}`,
    `Notes: ${yscalar(digest)}`,
    `people: ${ylist(attendee ? [attendee] : [])}`,
    `tags: ${ylist(tags)}`,
    `Source: ${yscalar('DingTalk 听记')}`,
    `source_id: ${yscalar(basic.taskUuid || listed.taskUuid)}`,
    `source_url: ${yscalar(sourceUrl)}`,
    `meeting_start: ${yscalar(shanghaiIso(startMs) || '')}`,
    `meeting_end: ${yscalar(shanghaiIso(endMs) || '')}`,
    `duration_minutes: ${durationMin ?? 0}`,
    `speakers: ${ylist(speakers)}`,
    `source_hash: ${yscalar(hash)}`,
    `transcript_paragraphs: ${paragraphs.length}`,
    '---',
  ].join('\n');

  const markdown = `${frontmatter}\n\n${body.join('\n')}\n`;

  return {
    taskUuid: basic.taskUuid || listed.taskUuid,
    meetingType,
    title,
    basename: `${datePart(startMs)} - ${safeName(meetingType)} - ${safeName(title)}.md`,
    markdown,
    hash,
    digest,
  };
}

/** uuid → { filepath, hash } from the notes already on disk. Content-based
 *  dedupe: survives a state file being lost, and reflects reality. */
function readImported(dir) {
  const imported = new Map();
  if (!existsSync(dir)) return imported;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    const filepath = path.join(dir, name);
    let head;
    try {
      // Frontmatter only: everything we look for is above the second `---`.
      const raw = readFileSync(filepath, 'utf8');
      head = raw.slice(0, raw.indexOf('\n---', 4) === -1 ? 6000 : raw.indexOf('\n---', 4) + 4);
    } catch {
      continue;
    }
    const id = head.match(/^source_id:\s*"?([^"\n]+)"?$/m)?.[1];
    if (!id) continue;
    const hash = head.match(/^source_hash:\s*"?([^"\n]+)"?$/m)?.[1] || '';
    imported.set(id.trim(), { filepath, hash: hash.trim() });
  }
  return imported;
}

function uniquePath(dir, basename) {
  let candidate = basename;
  const stem = basename.replace(/\.md$/, '');
  for (let n = 2; existsSync(path.join(dir, candidate)); n += 1) {
    candidate = `${stem}-${n}.md`;
  }
  return candidate;
}

function triggerGbrainSync() {
  if (!GBRAIN_HOOK_URL) return;
  fetch(GBRAIN_HOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'dingtalk-minutes' }),
  }).catch((e) => log(`gbrain hook failed: ${e.message}`));
}

function listMinutes() {
  const command =
    LIST_SOURCE === 'mine' ? '+list-mine' : LIST_SOURCE === 'shared' ? '+list-shared' : '+list-all';
  const result = runDws(['minutes', command]);
  const rows = result?.minutes || result?.result?.minutes || [];
  return Array.isArray(rows) ? rows : [];
}

/**
 * `+detail` exits non-zero when *any* selected artifact fails, and a short call
 * has no verbatim transcript at all (DingTalk answers that page with
 * "no result.paragraphList"). Rather than skipping such a minutes entry, retry
 * for the artifacts that do exist and mark the note accordingly.
 */
function fetchDetail(taskUuid) {
  const full = runDws([
    'minutes',
    '+detail',
    '--id',
    taskUuid,
    '--page-limit',
    '100',
  ]);
  if (full && full.complete === true && (full.failureCount ?? 0) === 0) {
    return { detail: full, transcriptAvailable: true };
  }
  const lite = runDws([
    'minutes',
    '+detail',
    '--id',
    taskUuid,
    '--artifacts',
    'basic,summary,keywords,todos',
  ]);
  if (lite && lite.complete === true && (lite.failureCount ?? 0) === 0) {
    return { detail: lite, transcriptAvailable: false };
  }
  return { detail: null, transcriptAvailable: false };
}

// ── promise-keeper：转写里谁说了「回头/下周给你」就投给台账入口 ──
const PROMISE_INGEST_URL =
  process.env.WORKDASH_INGEST_URL ||
  'http://workdash:3001/api/promise-keeper/ingest';
const PROMISE_HINT_RE =
  /(回头|回头发|稍后|等下|待会|稍等|晚点|改天|明天|后天|周末|下周|下次|过两天|今天内|这周|本周|月底|给你|发你|发过去|告诉你|帮你|替你|答应|承诺|安排|整理|查一下|问问|跟进|回复你|答复你|联系你|记得)/;

/** 转写段落 → 承诺候选（fire-and-forget，一次一段，台账自己判重）。 */
function postMinutePromises(detail, relPath, meetingTitle) {
  try {
    const paragraphs = Array.isArray(detail?.transcript?.paragraphList)
      ? detail.transcript.paragraphList
      : [];
    let hits = 0;
    let prevSpeaker = '';
    for (const p of paragraphs) {
      const text = String(
        p?.content || p?.text || p?.body || '',
      ).trim();
      const speaker = String(p?.speakerName || p?.speaker || p?.nick || '');
      if (text && PROMISE_HINT_RE.test(text)) {
        hits += 1;
        fetch(PROMISE_INGEST_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            source: 'minutes',
            speaker,
            // 听记是逐句投的：说话人上一句的对方常常就是承诺对象。
            content: text,
            conversationTitle: meetingTitle,
            sourceRef: relPath,
            occurredAt: p?.beginTime ? new Date(p.beginTime).toISOString() : '',
            otherPartyHint: prevSpeaker && prevSpeaker !== speaker ? prevSpeaker : '',
          }),
          signal: AbortSignal.timeout(5000),
        }).catch(() => {});
      }
      if (speaker) prevSpeaker = speaker;
    }
    if (hits) log(`promise-keeper: ${hits} 句候选已投递 (${meetingTitle})`);
  } catch (e) {
    log(`promise-keeper 投递失败（忽略）: ${e.message}`);
  }
}

async function importOne(listed, existing) {
  const { detail, transcriptAvailable } = fetchDetail(listed.taskUuid);
  if (!detail) {
    log(`· ${listed.title}: detail failed, retrying next cycle`);
    return 'failed';
  }
  const summaryReady = String(
    detail.summary?.result?.fullSummary || '',
  ).trim();
  const paragraphCount = (detail.transcript?.paragraphList || []).length;
  if (!summaryReady && !paragraphCount) {
    log(`· ${listed.title}: no artifacts ready yet, retrying next cycle`);
    return 'pending';
  }
  if (!transcriptAvailable && paragraphCount === 0) {
    log(`· ${listed.title}: 钉钉未提供逐字稿（通话过短?），只导入摘要`);
  }

  const note = buildNote(detail, listed, { transcriptAvailable });

  if (existing?.hash && existing.hash === note.hash) {
    log(`· unchanged ${path.basename(existing.filepath)}`);
    return 'skipped';
  }

  if (DRY_RUN) {
    log(
      `DRY RUN ${note.basename} (${Math.round(note.markdown.length / 1024)} KB) → ${path.join(TARGET_DIR, note.basename)}`,
    );
    log(
      `         type=${note.meetingType} hash=${note.hash.slice(0, 12)} digest=${JSON.stringify(note.digest)}`,
    );
    return 'imported';
  }

  mkdirSync(TARGET_DIR, { recursive: true });
  // When refreshing, keep the file where it is: the basename is the meeting's
  // identity in the vault (the indexer derives `notes.filepath`/title from it).
  const target =
    existing && UPDATE_MODE === 'overwrite' ?
      existing.filepath
    : path.join(TARGET_DIR, uniquePath(TARGET_DIR, note.basename));
  writeFileSync(target, note.markdown, 'utf8');
  log(
    `✓ ${path.relative(VAULT_DIR, target)} (${Math.round(note.markdown.length / 1024)} KB, hash ${note.hash.slice(0, 12)})`,
  );
  if (!DRY_RUN) {
    postMinutePromises(
      detail,
      path.relative(VAULT_DIR, target),
      cleanTitle(listed.title || '听记'),
    );
  }
  return 'imported';
}

async function cycle() {
  const rows = listMinutes();
  if (!rows.length) {
    log('no minutes returned (dws 登录态过期?)');
    return;
  }
  const imported = readImported(TARGET_DIR);
  log(`${rows.length} minutes on DingTalk, ${imported.size} already in vault`);

  let done = 0;
  let added = 0;
  for (const listed of rows) {
    if (!listed?.taskUuid) continue;
    if (done >= MAX_PER_CYCLE) {
      log(`stopping at ${MAX_PER_CYCLE} imports this cycle (rest next cycle)`);
      break;
    }
    const existing = imported.get(String(listed.taskUuid));
    if (existing && UPDATE_MODE === 'skip') {
      log(
        `· skip ${cleanTitle(listed.title)} (already at ${path.basename(existing.filepath)})`,
      );
      continue;
    }
    const outcome = await importOne(listed, existing);
    done += 1;
    if (outcome === 'imported') added += 1;
  }

  if (added > 0 && !DRY_RUN) {
    log(`${added} note(s) written — indexer will create the meetings rows`);
    triggerGbrainSync();
  }
}

async function main() {
  if (!existsSync(VAULT_DIR)) {
    console.error(
      `[minutes] vault dir ${VAULT_DIR} is missing — check DINGTALK_MINUTES_VAULT_DIR`,
    );
    process.exit(1);
  }
  log(
    `DingTalk minutes importer (vault: ${TARGET_DIR}, every ${INTERVAL_S}s, transcript=${INCLUDE_TRANSCRIPT ? 'on' : 'off'}, update=${UPDATE_MODE}${DRY_RUN ? ', DRY RUN' : ''})`,
  );
  for (;;) {
    try {
      await cycle();
    } catch (e) {
      console.error(`[minutes] cycle error: ${e?.stack || e}`);
    }
    await new Promise((r) => setTimeout(r, INTERVAL_S * 1000));
  }
}

main().catch((e) => {
  console.error(`[minutes] fatal: ${e?.stack || e}`);
  process.exit(1);
});
