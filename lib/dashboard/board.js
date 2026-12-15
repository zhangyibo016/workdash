/**
 * lib/dashboard/board.js — 建议栏的编排与缓存（服务端）。
 *
 * 调用预算（省模型调用是硬指标）：
 *  1. 缓存新鲜（默认 5 分钟）→ 直接返回，一次事实采集都不做；
 *  2. 候选指纹没变（同一批事）→ 复用上一版版面，不调模型；
 *  3. 有新出现的高价值候选 → 才允许调模型；
 *  4. 同一时段内最多一次（10 分钟间隔）+ 每日上限 8 次；
 *  5. 23:00–07:00 静默，只有手动刷新能穿透；
 *  6. 模型失败/不合法 → 规则版面，绝不空屏。
 */

import crypto from 'node:crypto';
import { zonedParts } from './time';
import { collectFacts } from './facts';
import { buildCandidates } from './candidates';
import { rulesBoard, metricsBlock, digestBlock } from './rulesBoard';
import { orchestrateBoard, PROMPT_VERSION } from './llm';
import { readDigest } from './digest';
import { readJson, writeJson } from './store';

const BOARD_FILE = 'board.json';
const STATE_FILE = 'state.json';

export const CACHE_TTL_MS = 5 * 60 * 1000;
export const MAX_CALLS_PER_DAY = Number(process.env.DASHBOARD_MAX_CALLS_PER_DAY || 20);
const MIN_CALL_INTERVAL_MS = 10 * 60 * 1000;
const QUIET_START = 23 * 60;
const QUIET_END = 7 * 60;
/** 达到这个价值的候选才值得为它叫一次模型。 */
const EVENT_SCORE = 55;
const MAX_BLOCKS = 6;

/**
 * @param {{force?: boolean, source?: string}} [options]
 */
export async function getBoard({ force = false, source = 'view' } = {}) {
  const now = new Date();
  const state = await readState();
  const cached = await readJson(BOARD_FILE, null);

  // 1) 缓存新鲜：不做事实采集，直接回；但早报可能刚生成，顺手补上（读一个文件很便宜）。
  if (!force && cached?.timeZone && now.getTime() < Number(cached.expiresAt || 0)) {
    const z = zonedParts(now, cached.timeZone);
    if (cached.day === z.dateStr) {
      const digest = await readDigest(z.dateStr);
      if (digest && cached.digest?.generatedAt !== digest.generatedAt) {
        const board = {
          ...cached,
          digest,
          blocks: withDigest(cached.blocks || [], digest),
          refreshedAt: now.toISOString(),
        };
        await writeJson(BOARD_FILE, board);
        return decorate(board, { cached: true, now });
      }
      return decorate(cached, { cached: true, now });
    }
  }

  // 2) 采集事实 + 造候选。
  const facts = await collectFacts({ now });
  const z = zonedParts(now, facts.timeZone);
  const digest = await readDigest(z.dateStr);
  const feedback = activeFeedback(state, now.getTime());

  const { candidates, relaxed } = buildCandidates(facts, {
    minCount: 3,
    maxCount: 20,
    suppressed: feedback.suppressed,
    boosts: feedback.boosts,
  });

  const coreHash = hashCandidates(z.dateStr, candidates);
  const factsHash = hashCandidates(z.dateStr, candidates, digest?.generatedAt || null);

  // 3) 同一批事：复用上一版版面（早报后来生成时补一块，不重排）。
  if (!force && cached?.day === z.dateStr && cached.coreHash === coreHash) {
    const blocks = withDigest(cached.blocks || [], digest);
    const board = {
      ...cached,
      factsHash,
      digest: digest || null,
      blocks,
      expiresAt: now.getTime() + CACHE_TTL_MS,
      refreshedAt: now.toISOString(),
    };
    await writeJson(BOARD_FILE, board);
    return decorate(board, { cached: true, now });
  }

  // 4) 是否值得调模型。
  const gate = canCallModel({ state, z, candidates, force, hasCache: Boolean(cached) });
  let modelBlocks = null;
  let model = null;
  let degraded = true;
  let degradedReason = null;

  if (gate.ok) {
    // 先记尝试时间：失败也要占最小间隔，否则模型全挂时每次缓存未命中
    // 都会把整条回退链（每个模型 15–60s）重新走一遍，请求全程被挂住。
    await recordAttempt(state, { z });
    if (force) {
      // 手动刷新：用户明确在等结果，同步等模型。
      const previous = cached?.day === z.dateStr ? cached : null;
      const result = await orchestrateBoard({ candidates, facts, z, previous });
      const topScore = candidates[0]?.score || 0;
      // 模型说「没什么事」但候选里明明有高分项时，不采信这一版，改用规则版面。
      const trustworthy = result && (result.blocks.length > 0 || topScore < 60);
      if (trustworthy) {
        modelBlocks = result.blocks;
        model = result.model;
        degraded = false;
        await recordCall(state, { z, coreHash, candidates, now });
      }
    } else {
      // 普通浏览：绝不为了等模型把请求按住几十秒。立即返回规则版面
      // （含当天早报块），编排交后台单飞任务；成功后写 board.json，
      // 下一次请求自然读到 AI 版面。
      scheduleOrchestration({
        candidates,
        facts,
        z,
        relaxed,
        coreHash,
        previous: cached?.day === z.dateStr ? cached : null,
      });
      degradedReason = 'model-pending';
    }
  }

  const blocks = modelBlocks
    ? assembleBlocks(modelBlocks, facts, digest)
    : rulesBoard({ candidates, facts, digest }).blocks;

  const board = {
    day: z.dateStr,
    timeZone: facts.timeZone,
    weekdayZh: z.weekdayZh,
    generatedAt: now.toISOString(),
    refreshedAt: now.toISOString(),
    expiresAt: now.getTime() + CACHE_TTL_MS,
    mode: modelBlocks ? 'llm' : 'rules',
    model,
    promptVersion: PROMPT_VERSION,
    degraded,
    degradedReason: modelBlocks ? null : degradedReason || gate.reason || 'model-unavailable',
    relaxed,
    coreHash,
    factsHash,
    blocks: blocks.slice(0, MAX_BLOCKS),
    candidates,
    digest: digest || null,
    budget: (() => {
      const budget = normalizeBudget(state.budget, z.dateStr);
      return { used: budget.calls, limit: MAX_CALLS_PER_DAY };
    })(),
    source,
  };

  await writeJson(BOARD_FILE, board);
  return decorate(board, { cached: false, now });
}

/** 用户点「有用 / 忽略」后写入反馈，下一次生成生效。 */
export async function recordFeedback({ candidateIds = [], verdict = 'ignore', blockId = null } = {}) {
  const state = await readState();
  const now = Date.now();
  const items = { ...(state.feedback?.items || {}) };

  for (const rawId of candidateIds) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    if (verdict === 'ignore') {
      items[id] = { verdict: 'ignore', until: now + 24 * 3600 * 1000 };
    } else if (verdict === 'hide') {
      // 右键「不再显示」：长期隐藏（记录 till=null 表示永久，除非 reset）。
      items[id] = { verdict: 'ignore', until: null, hiddenAt: now };
    } else if (verdict === 'useful') {
      items[id] = { verdict: 'useful', until: now + 7 * 86400 * 1000 };
    } else {
      delete items[id];
    }
  }

  state.feedback = { ...(state.feedback || {}), items };
  state.feedbackLog = [...(state.feedbackLog || []).slice(-200), {
    at: new Date(now).toISOString(),
    blockId,
    candidateIds: candidateIds.map(String).slice(0, 10),
    verdict,
  }];
  await writeState(state);

  // 反馈立即生效——但只做「外科手术」：从缓存版面的块里剔除这些候选，
  // 被清空的块才移除（plan 块至少要剩两步）。不做整版重排：
  // 重新编排会把其它卡片也换掉（用户看到「藏一条消息整个版面都变了」），
  // 还可能回落规则版面或烧编排预算。隐藏记录已持久化，下次 TTL 重排自然生效。
  if (verdict === 'hide' || verdict === 'ignore') {
    const board = await readJson(BOARD_FILE, null);
    if (board && Array.isArray(board.blocks)) {
      const hideSet = new Set(candidateIds.map(String));
      const filtered = board.blocks
        .map((block) => {
          if (Array.isArray(block.candidates)) {
            return { ...block, candidates: block.candidates.filter((id) => !hideSet.has(id)) };
          }
          if (Array.isArray(block.steps)) {
            return { ...block, steps: block.steps.filter((step) => !hideSet.has(String(step?.id))) };
          }
          return block;
        })
        .filter((block) => {
          if (Array.isArray(block.candidates)) return block.candidates.length > 0;
          if (block.type === 'plan') return (block.steps || []).length >= 2;
          return true;
        });
      const next = { ...board, blocks: filtered };
      await writeJson(BOARD_FILE, next);
      return next;
    }
  }

  // useful/reset：记录已落 state，下次 TTL 重排生效；先原样返回当前版面。
  const board = await readJson(BOARD_FILE, null);
  if (board && Array.isArray(board.blocks)) return board;
  return getBoard({ force: false, source: 'feedback' });
}

export async function readState() {
  const state = await readJson(STATE_FILE, null);
  return state && typeof state === 'object' ? state : {};
}

export async function writeState(state) {
  await writeJson(STATE_FILE, state);
}

// ─────────────────────────── 内部 ───────────────────────────

function decorate(board, { cached, now }) {
  return {
    ok: true,
    day: board.day,
    timeZone: board.timeZone,
    weekdayZh: board.weekdayZh,
    generatedAt: board.generatedAt,
    refreshedAt: board.refreshedAt || board.generatedAt,
    mode: board.mode,
    model: board.model || null,
    degraded: Boolean(board.degraded),
    degradedReason: board.degradedReason || null,
    relaxed: Boolean(board.relaxed),
    cached: Boolean(cached),
    stale: board.day !== zonedParts(now, board.timeZone).dateStr,
    expiresAt: board.expiresAt,
    blocks: board.blocks || [],
    candidates: board.candidates || [],
    digest: board.digest || null,
    budget: board.budget || { used: 0, limit: MAX_CALLS_PER_DAY },
  };
}

function hashCandidates(day, candidates, digestStamp = null) {
  const payload = JSON.stringify({
    day,
    digest: digestStamp,
    items: candidates
      .map((candidate) => `${candidate.id}:${Math.round(candidate.score / 10)}`)
      .sort(),
  });
  return crypto.createHash('sha1').update(payload).digest('hex');
}

function activeFeedback(state, nowMs) {
  const items = state?.feedback?.items || {};
  const suppressed = new Set();
  const boosts = {};
  for (const [id, entry] of Object.entries(items)) {
    if (!entry) continue;
    if (entry.verdict === 'ignore') {
      // until=null 是右键「不再显示」的永久隐藏；有 until 的按到期时间判断。
      if (entry.until != null && Number(entry.until) < nowMs) continue;
      suppressed.add(id);
    } else if (entry.verdict === 'useful') {
      if (Number(entry.until || 0) < nowMs) continue;
      boosts[id] = 8;
    }
  }
  return { suppressed, boosts };
}

function canCallModel({ state, z, candidates, force, hasCache }) {
  const budget = normalizeBudget(state.budget, z.dateStr);
  if (budget.calls >= MAX_CALLS_PER_DAY) {
    return { ok: false, reason: 'daily-budget' };
  }
  if (!force) {
    if (z.minutes >= QUIET_START || z.minutes < QUIET_END) {
      return { ok: false, reason: 'quiet-hours' };
    }
    // 尝试（含失败）也占间隔：lastAttemptAt 在调用前就写，失败链因此受限。
    const lastAt = budget.lastAttemptAt || budget.lastCallAt;
    if (lastAt && Date.now() - Number(lastAt) < MIN_CALL_INTERVAL_MS) {
      return { ok: false, reason: 'min-interval' };
    }
    const seen = new Set(budget.seenIds || []);
    const hasNewEvent = candidates.some(
      (candidate) => candidate.score >= EVENT_SCORE && !seen.has(candidate.id),
    );
    if (!hasNewEvent) {
      return { ok: false, reason: 'no-new-event' };
    }
    if (!hasCache) return { ok: true, reason: 'cold-start' };
  }
  return { ok: true };
}

function normalizeBudget(budget, day) {
  if (!budget || budget.day !== day) {
    return { day, calls: 0, lastCallAt: null, seenIds: [] };
  }
  return {
    day,
    calls: Number(budget.calls || 0),
    lastCallAt: budget.lastCallAt || null,
    lastAttemptAt: budget.lastAttemptAt || null,
    seenIds: Array.isArray(budget.seenIds) ? budget.seenIds : [],
  };
}

async function recordCall(state, { z, coreHash, candidates, now }) {
  const budget = normalizeBudget(state.budget, z.dateStr);
  const seen = new Set(budget.seenIds || []);
  for (const candidate of candidates) seen.add(candidate.id);
  const seenIds = [...seen].slice(-60);
  state.budget = {
    day: z.dateStr,
    calls: budget.calls + 1,
    lastCallAt: now.getTime(),
    lastCoreHash: coreHash,
    seenIds,
  };
  await writeState(state);
}

/** 调用模型前记一笔尝试时间（不计数），让最小间隔对失败链同样生效。 */
async function recordAttempt(state, { z }) {
  const budget = normalizeBudget(state.budget, z.dateStr);
  state.budget = {
    ...budget,
    lastAttemptAt: Date.now(),
  };
  await writeState(state);
}

/** 后台编排单飞锁：同一时刻只允许一条编排任务在跑。 */
let inflightOrchestration = null;

/**
 * 后台跑 AI 编排，成功后写 board.json；请求线程不等待——
 * view 请求因此永远不再被模型回退链挂住（最坏 45s+）。
 * 写盘前比对 generatedAt，避免覆盖期间产生的更新版面（如手动刷新）。
 */
function scheduleOrchestration({ candidates, facts, z, relaxed, coreHash, previous }) {
  if (inflightOrchestration) return;
  const startedAt = Date.now();
  inflightOrchestration = (async () => {
    try {
      const result = await orchestrateBoard({ candidates, facts, z, previous });
      const topScore = candidates[0]?.score || 0;
      const trustworthy = result && (result.blocks.length > 0 || topScore < 60);
      if (!trustworthy) return;
      const state = await readState();
      await recordCall(state, { z, coreHash, candidates, now: new Date() });
      const current = await readJson(BOARD_FILE, null);
      if (current && new Date(current.generatedAt || 0).getTime() > startedAt) return;
      const digest = await readDigest(z.dateStr);
      const blocks = assembleBlocks(result.blocks, facts, digest);
      const budget = normalizeBudget(state.budget, z.dateStr);
      const board = {
        day: z.dateStr,
        timeZone: facts.timeZone,
        weekdayZh: z.weekdayZh,
        generatedAt: new Date().toISOString(),
        refreshedAt: new Date().toISOString(),
        expiresAt: Date.now() + CACHE_TTL_MS,
        mode: 'llm',
        model: result.model,
        promptVersion: PROMPT_VERSION,
        degraded: false,
        degradedReason: null,
        relaxed,
        coreHash,
        factsHash: hashCandidates(z.dateStr, candidates, digest?.generatedAt || null),
        blocks: blocks.slice(0, MAX_BLOCKS),
        candidates,
        digest: digest || null,
        budget: { used: budget.calls, limit: MAX_CALLS_PER_DAY },
        source: 'background',
      };
      await writeJson(BOARD_FILE, board);
      console.log('[dashboard] 后台编排完成，版面已更新');
    } catch (error) {
      console.warn('[dashboard] 后台编排失败:', error?.message || error);
    } finally {
      inflightOrchestration = null;
    }
  })();
}

function assembleBlocks(modelBlocks, facts, digest) {
  const blocks = [...modelBlocks];
  const metrics = metricsBlock(facts, 'b-metrics', 2);
  if (metrics) blocks.push(metrics);
  if (digest) blocks.push(digestBlock(digest));
  return blocks.slice(0, MAX_BLOCKS);
}

function withDigest(blocks, digest) {
  if (!digest) return blocks;
  if (blocks.some((block) => block.type === 'digest')) {
    return blocks.map((block) =>
      block.type === 'digest' ? digestBlock(digest) : block,
    );
  }
  return [...blocks, digestBlock(digest)].slice(0, MAX_BLOCKS);
}
