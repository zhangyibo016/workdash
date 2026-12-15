/**
 * lib/promiseKeeper.js — 承诺追踪器（promise-keeper）。
 *
 * 从两个来源抽「软承诺」：钉钉聊天（services/dingtalk-monitor POST /ingest）
 * 和 AI 听记（services/dingtalk-minutes POST /ingest，带转写文本）。流程：
 *
 *   粗筛（字面提示词，省模型调用）→ LLM 判定（是否承诺/对方是谁/什么时候）
 *   → fingerprint 去重入账 → 分派：
 *       本人承诺 → 写 tasks/…md（Type: task）→ 索引器变成看板待办
 *       AI 承诺  → 到期由 startPromiseWorker 兑现（重新查知识库后答复对方）
 *   → gbrain 台账页（promises/承诺台账.md）→ triggerGbrainSync 进大脑。
 *
 * 触发词「我答应过谁什么」「这周有没有欠人的」由 MCP 工具
 * promise_keeper_list 回答（lib/mcp/tools/promiseKeeper.js）。
 */

import { createHash } from 'node:crypto';
import prisma from './db.js';
import { writeNote, ensureUniqueFilename } from './vault.js';
import { triggerGbrainSync } from './gbrainSync.js';
import { sendToAllSubscriptions } from './push.js';
import { loadSettings } from './dingtalkMonitor/settings.js';
import {
  completeChat,
  resolveModelVariable,
  fetchKnowledge,
  generateFollowUp,
} from './dingtalkMonitor/generate.js';

// ─────────────────────────── 粗筛 ───────────────────────────

/**
 * 字面粗筛：命中才值得问模型。宁滥勿缺——判定器便宜，漏掉的承诺才贵。
 * 比监控自己的 PROMISE_HINT_RE 更宽：这里还要抓「本人随口应下的」承诺。
 */
export const PROMISE_HINT_RE =
  /(回头|回头发|稍后|等下|一会|晚点|待会儿|改天|明天|后天|周末|下周|下次|过两天|过会儿|稍等|马上|随后|晚上|中午|下午|今天内|这周|这周内|本周|月底|给你|发你|发过去|告诉你|告诉你|帮你|替你|答应|承诺|说到做到|安排|整理|总结|写个|查一下|查查|看看|问问|跟进|回复你|答复你|联络|联系你|记得|别忘了)/;

// ─────────────────────────── LLM 判定 ───────────────────────────

/**
 * 让模型判定一段话里有没有软承诺。
 * @param {object} args
 * @param {string} args.text          发言原文（可含上下文）
 * @param {string} [args.speaker]     说话人（判定 maker 用）
 * @param {string} [args.selfNames]   本人名字列表
 * @param {string} [args.occurredAt]  发生时间（相对时间“下周”以它为基准）
 * @param {string} [args.modelVariable] 模型中枢变量名/label
 * @param {boolean} [args.isSingle]   单聊（对方就是唯一的会话对象）
 * @param {string} [args.conversationTitle] 会话名（单聊常是对方名字）
 * @param {string} [args.otherPartyHint] 最近跟他说话的人（群聊里的头号嫌疑）
 * @returns {Promise<null | { maker:'self'|'ai', counterparty:string, task:string,
 *                          dueAt:Date|null, dueKnown:boolean }>}
 *   null = 没有承诺或判定失败（一律当没有）。
 */
export async function judgePromise({
  text,
  speaker = '',
  selfNames = [],
  occurredAt = '',
  modelVariable,
  isSingle = false,
  conversationTitle = '',
  otherPartyHint = '',
}) {
  const modelVar = resolveModelVariable(modelVariable);
  if (!modelVar) return null;

  const base = occurredAt ? new Date(occurredAt) : new Date();
  const weekday = '日一二三四五六'[base.getDay()];
  // step-3.7 这类思考模型先输出推理再给结论，256 token 会吃到只剩空 content；
  // 放宽到 1024 并重试两次（同 detectPromiseReply 的容错策略）。
  for (let attempt = 0; attempt < 3; attempt += 1) {
  try {
    const out = await completeChat({
      modelVar,
      system: '你是承诺抽取器。只输出一行 JSON，不要解释，不要输出其他内容。',
      user: [
        '从下面的发言里抽「软承诺」：说话人答应以后为对方做某件事',
        '（「我回头发你」「下周给你」「我查一下等下告诉你」「答应你周末整理」都算）。',
        '别人向说话人提要求但说话人没答应，不算；谈论第三方的承诺，不算；',
        '纯客套（「回头见」「有空聚」）不算。',
        '课堂与作业材料里的指令不算：练习题、角色扮演任务、阅读/听力指令',
        '（role-play、practice、read paragraphs、check homework 这类）是作业',
        '内容，不是说话人答应对方做某事。',
        '',
        `现在的时间：${base.toISOString()}（星期${weekday}）`,
        speaker ? `说话人：${speaker}` : '',
        selfNames.length ? `（这些名字是同一个人：${selfNames.join('、')}）` : '',
        isSingle
          ? `会话：单聊「${conversationTitle || '对方'}」—— counterparty 就是这个会话对象，不需要对方名字出现在发言里。`
          : conversationTitle ? `会话：群「${conversationTitle}」` : '',
        otherPartyHint && !isSingle
          ? `最近和说话人对话的是「${otherPartyHint}」——发言里说“发你/给你”这类没有名字的对象，多半就是这个人。`
          : '',
        `发言：${String(text || '').slice(0, 800)}`,
        '',
        '输出格式：',
        '{"promise":true,"maker":"self或ai（说话人是不是本人，是则self），',
        ' "counterparty":"对方称呼（按会话线索推断；单聊就是会话对象；实在看不出才空串）","task":"要做的事，具体一句话",',
        ' "due_at":"ISO时间或null","due_known":true或false（明确说了时间才是true）}',
        '没有承诺就输出 {"promise":false}',
      ]
        .filter(Boolean)
        .join('\n'),
      maxTokens: 1024,
      temperature: 0,
      timeoutMs: 30000,
    });
    const match = String(out).match(/\{[\s\S]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]);
    if (parsed?.promise !== true) return null;
    const task = String(parsed?.task || '').trim();
    if (!task) return null;
    let dueAt = null;
    if (parsed?.due_at) {
      const d = new Date(parsed.due_at);
      if (!Number.isNaN(d.getTime())) dueAt = d;
    }
    return {
      maker: parsed?.maker === 'ai' ? 'ai' : 'self',
      counterparty: String(parsed?.counterparty || '').trim(),
      task,
      dueAt,
      dueKnown: parsed?.due_known === true && Boolean(dueAt),
    };
  } catch (error) {
    console.error(
      `[promise-keeper] 判定失败（第 ${attempt + 1} 次）:`,
      error.message || error,
    );
    continue;
  }
  }
  return null;
}

// ─────────────────────────── 入账 ───────────────────────────

function fingerprintOf(candidate) {
  const norm = String(candidate.content || '')
    .replace(/[\s\u3000]+/g, '')
    .slice(0, 200);
  return createHash('sha256')
    .update(
      [
        candidate.source || 'chat',
        candidate.sourceRef || candidate.conversationId || '',
        norm,
      ].join('\u0000'),
    )
    .digest('hex')
    .slice(0, 32);
}

/**
 * 候选承诺入账。粗筛不命中直接丢；判定通过则去重写入并分派。
 * 所有异常都吞掉打日志——承诺抽取绝不能弄挂消息链路。
 * @param {object} candidate
 * @param {string} candidate.source       chat | minutes
 * @param {string} candidate.content      发言原文
 * @param {string} [candidate.speaker]
 * @param {string} [candidate.conversationId]
 * @param {string} [candidate.conversationTitle]
 * @param {string} [candidate.sourceRef]  messageId 或 meeting 笔记路径
 * @param {string} [candidate.occurredAt]
 * @returns {Promise<{created:boolean, entry:object|null}>}
 */
export async function ingestPromise(candidate) {
  try {
    const content = String(candidate?.content || '').trim();
    if (!content) return { created: false, entry: null };
    // AI 代发（dws 脚本回复）的内容不进台账：那不是本人许下的承诺，写进
    // 知识库只会得到一串「承诺-帮对方查找…」。判定 AI 只看发送标记，不看
    // 措辞——之前靠「【自动回复】」「没查到」这类字面规则，模型换个说法就漏。
    if (candidate?.fromAi === true) return { created: false, entry: null };
    if (!PROMISE_HINT_RE.test(content)) {
      return { created: false, entry: null };
    }

    let verdict;
    {
      const cfg = await loadSettings().catch(() => null);
      const selfNames = [
        ...(cfg?.global?.selfNames || []),
        '张三',
      ].filter(Boolean);
      verdict = await judgePromise({
        text: content,
        speaker: candidate.speaker || '',
        selfNames,
        occurredAt: candidate.occurredAt || '',
        modelVariable: cfg?.model?.variable || '',
        isSingle: candidate.isSingle === true,
        conversationTitle: candidate.conversationTitle || '',
        otherPartyHint: candidate.otherPartyHint || '',
      });
    }
    if (!verdict) return { created: false, entry: null };

    const fingerprint = fingerprintOf(candidate);
    const existing = await prisma.promiseEntry.findUnique({ where: { fingerprint } });
    if (existing) return { created: false, entry: existing };

    const entry = await prisma.promiseEntry.create({
      data: {
        fingerprint,
        source: candidate.source || 'chat',
        maker: verdict.maker,
        makerName: candidate.speaker || null,
        // 单聊里对方就是会话对象：判定器没抽出名字时用会话名兜底。
        counterparty:
          verdict.counterparty ||
          (candidate.isSingle ? String(candidate.conversationTitle || '').trim() : ''),
        quote: content.slice(0, 500),
        task: verdict.task,
        dueAt: verdict.dueAt,
        dueKnown: verdict.dueKnown,
        conversationId: candidate.conversationId || null,
        conversationTitle: candidate.conversationTitle || null,
        sourceRef: candidate.sourceRef || null,
      },
    });
    console.log(
      `[promise-keeper] 入账 ${verdict.maker === 'ai' ? 'AI' : '本人'}承诺 → ${verdict.counterparty || '?'}: ${verdict.task}`,
    );

    await dispatch(entry);
    syncLedgerPage().catch(() => {});
    return { created: true, entry };
  } catch (error) {
    console.error('[promise-keeper] 入账失败:', error.message || error);
    return { created: false, entry: null };
  }
}

// ─────────────────────────── 分派 ───────────────────────────

/** 本人承诺 → 看板待办（tasks/ 下的任务笔记，索引器自动入 Task 表）。 */
async function createKanbanTask(entry) {
  const base = entry.task.slice(0, 40).replace(/[/\\:*?"<>|#\[\]]/g, ' ').replace(/\s+/g, ' ').trim() || '承诺';
  const date = (entry.dueAt || new Date()).toISOString().slice(0, 10);
  const relPath = await ensureUniqueFilename('tasks', `${date}-承诺-${base}.md`);
  const front = [
    '---',
    'type: task',
    'Status: Todo',
    entry.dueAt ? `When: ${entry.dueAt.toISOString()}` : '',
    `Priority Level: ${entry.dueKnown ? 'High' : 'Medium'}`,
    'Context: Personal',
    `Notes: 承诺对象：${entry.counterparty || '（未识别）'}；来源：${sourceLabel(entry)}`,
    '---',
    '',
    `# ${entry.task}`,
    '',
    `> ${entry.quote}`,
    '',
    `- 来源：${sourceLabel(entry)}`,
    `- 承诺对象：${entry.counterparty || '（未识别）'}`,
    entry.dueAt ? `- 约定时间：${entry.dueAt.toISOString()}` : '- 约定时间：（没说死，尽快）',
    '',
  ]
    .filter((line) => line !== '')
    .join('\n');
  await writeNote(relPath, front, { atomic: true });
  return relPath;
}

function sourceLabel(entry) {
  if (entry.source === 'minutes') return `AI 听记（${entry.sourceRef || '未知会议'}）`;
  if (entry.source === 'manual') return '手工录入';
  return `钉钉（${entry.conversationTitle || entry.conversationId || '未知会话'}）`;
}

async function dispatch(entry) {
  if (entry.maker !== 'self') return; // AI 承诺由 worker 到期兑现
  try {
    const relPath = await createKanbanTask(entry);
    const updated = await prisma.promiseEntry.update({
      where: { id: entry.id },
      data: { taskNotePath: relPath },
    });
    triggerGbrainSync('promise-keeper kanban task');
    return updated;
  } catch (error) {
    console.error('[promise-keeper] 看板任务创建失败:', error.message || error);
    return entry;
  }
}

// ─────────────────────── gbrain 台账页 ───────────────────────

const LEDGER_PATH = 'promises/承诺台账.md';
const LEDGER_MAX_ROWS = 200;
/**
 * Write the ledger back into the vault so gbrain indexes it. Disabled by
 * default in this deployment: the ledger stays in WorkDash's database only and
 * must not be stored in gbrain. Set PROMISE_LEDGER_PAGE=on to restore the page.
 */
const LEDGER_PAGE_ENABLED = process.env.PROMISE_LEDGER_PAGE === 'on';

/**
 * 把台账整体重写成 vault 里的一页（gbrain 索引后，大脑里就能搜到每一条
 * 承诺；页内 [[wikilink]] 顺带把对方挂成 mention）。全量重写而非追加，
 * 保证取消/完成的状态是最新事实。
 */
export async function syncLedgerPage() {
  if (!LEDGER_PAGE_ENABLED) return false;
  try {
    const entries = await prisma.promiseEntry.findMany({
      where: { status: { in: ['open', 'fulfilled'] } },
      orderBy: [{ status: 'asc' }, { dueAt: 'asc' }, { createdAt: 'desc' }],
      take: LEDGER_MAX_ROWS,
    });
    const open = entries.filter((e) => e.status === 'open');
    const done = entries.filter((e) => e.status === 'fulfilled');
    const row = (e) =>
      `| ${e.maker === 'ai' ? 'AI' : '我'} | ${e.counterparty || '（未识别）'} | ${e.task} | ${
        e.dueAt ? e.dueAt.toISOString().slice(0, 16).replace('T', ' ') : '—'
      }${e.dueKnown ? '' : '（约）'} | ${e.status === 'fulfilled' ? '✅ 已兑现' : '⏳ 未兑现'} | ${sourceLabel(e)} |`;
    const table = (list) =>
      list.length
        ? [
            '| 谁 | 对方 | 承诺 | 时间 | 状态 | 来源 |',
            '| --- | --- | --- | --- | --- | --- |',
            ...list.map(row),
            '',
          ].join('\n')
        : '（暂无）\n';
    const content = [
      '---',
      'type: knowledge',
      'tags: [promise-keeper, 承诺]',
      '---',
      '',
      '# 承诺台账',
      '',
      `> promise-keeper 自动维护：钉钉聊天 + AI 听记里的软承诺。更新于 ${new Date().toISOString()}。`,
      '',
      '## 未兑现（欠着的）',
      '',
      table(open),
      '## 已兑现',
      '',
      table(done),
      '',
    ].join('\n');
    await writeNote(LEDGER_PATH, content, { atomic: true });
    await prisma.promiseEntry.updateMany({
      where: { id: { in: entries.map((e) => e.id) }, gbrainSyncedAt: null },
      data: { gbrainSyncedAt: new Date() },
    });
    triggerGbrainSync('promise-keeper ledger');
    return true;
  } catch (error) {
    console.error('[promise-keeper] 台账页同步失败:', error.message || error);
    return false;
  }
}

// ─────────────────────────── 到期 worker ───────────────────────────

const TICK_MS = 60 * 1000;
// AI 承诺的快速跟进（30s 内存定时器）正常会先跑完；worker 只兜底
// 超过 dueAt + 宽限还没兑现的（进程重启丢定时器的情况）。
const AI_GRACE_MS = 5 * 60 * 1000;

let intervalId = null;

/** 兑现一条 AI 承诺：重新查知识库 → 生成答复 → 走钉钉 API 发出。 */
async function fulfilAiPromise(entry) {
  const modelVariable = (await loadSettings().catch(() => null))?.model?.variable || '';
  const knowledge = await fetchKnowledge(`${entry.counterparty} ${entry.task}`, {
    exclude: new Set(),
  });
  const text = await generateFollowUp({
    group: { name: entry.conversationTitle || '会话' },
    modelVariable,
    question: entry.quote,
    task: entry.task,
    promisedText: entry.quote,
    knowledge,
    historyText: '',
  });
  if (!text || String(text).trim().toUpperCase() === '[SILENT]') {
    await prisma.promiseEntry.update({
      where: { id: entry.id },
      data: { status: 'cancelled', fulfilledAt: new Date() },
    });
    console.log(`[promise-keeper] AI 承诺作罢（对方已不需要）: ${entry.task}`);
    return;
  }
  if (!entry.conversationId) {
    console.log('[promise-keeper] AI 承诺没有会话 id，无法发送，留台账:');
    return;
  }
  const base = process.env.WORKDASH_INTERNAL_URL || 'http://127.0.0.1:3001';
  const res = await fetch(`${base}/api/dingtalk/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      openConversationId: entry.conversationId,
      text,
    }),
    signal: AbortSignal.timeout(20000),
  }).catch((error) => ({ ok: false, error }));
  if (res?.ok) {
    await prisma.promiseEntry.update({
      where: { id: entry.id },
      data: { status: 'fulfilled', fulfilledAt: new Date() },
    });
    console.log(`[promise-keeper] AI 承诺已兑现 → ${entry.conversationTitle || entry.conversationId}: ${text.slice(0, 60)}`);
  } else {
    console.error('[promise-keeper] AI 承诺发送失败，下轮重试:', res?.error?.message || res?.status);
  }
}

/** 本人的承诺过期没办 → 推送提醒一次。返回是否真的送达（决定要不要写 remindedAt）。 */
async function remindSelfPromise(entry) {
  const payload = {
    title: '承诺到期',
    body: `你答应过 ${entry.counterparty || '对方'}：${entry.task}`,
    url: '/dingtalk-monitor',
  };
  const result = await sendToAllSubscriptions(payload);
  if (result.sent > 0) {
    console.log(`[promise-keeper] 承诺到期提醒已推: ${entry.task}`);
    return true;
  }
  return false;
}

async function tick() {
  const now = new Date();
  try {
    // AI 承诺：过宽限期还没兑现 → 兜底兑现。
    const aiDue = await prisma.promiseEntry.findMany({
      where: {
        maker: 'ai',
        status: 'open',
        // dueAt 为 null 的 AI 条目（如听记导入路径）也要兜底，否则永远停在 open。
        OR: [
          { dueAt: { lte: new Date(now.getTime() - AI_GRACE_MS) } },
          { dueAt: null, createdAt: { lte: new Date(now.getTime() - AI_GRACE_MS) } },
        ],
      },
      take: 3, // 一轮少办点，发消息有速率约束
    });
    for (const entry of aiDue) {
      await fulfilAiPromise(entry).catch((error) =>
        console.error('[promise-keeper] AI 兑现失败:', error.message || error),
      );
    }

    // 本人承诺：过期 + 还没提醒过 → 推一次。
    const selfDue = await prisma.promiseEntry.findMany({
      where: {
        maker: 'self',
        status: 'open',
        dueAt: { lte: now },
        remindedAt: null,
      },
      take: 10,
    });
    for (const entry of selfDue) {
      // 只有真正送达才标记；未配置/无订阅时保留 null，配置好后还能补发。
      const delivered = await remindSelfPromise(entry).catch(() => false);
      if (!delivered) continue;
      await prisma.promiseEntry
        .update({ where: { id: entry.id }, data: { remindedAt: new Date() } })
        .catch(() => {});
    }
  } catch (error) {
    console.error('[promise-keeper] worker 轮询失败:', error.message || error);
  }
}

export function startPromiseWorker() {
  if (intervalId) return;
  console.log('[promise-keeper] 承诺 worker 已启动（每分钟检查到期）');
  setTimeout(() => {
    tick();
    syncLedgerPage().catch(() => {});
  }, 60_000);
  intervalId = setInterval(tick, TICK_MS);
}

export function stopPromiseWorker() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
}
