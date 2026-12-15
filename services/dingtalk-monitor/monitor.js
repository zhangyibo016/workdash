#!/usr/bin/env node
/**
 * services/dingtalk-monitor/monitor.js — 钉钉群监视 · 自动回复常驻服务。
 *
 * 链路：读配置 → 按群起 `dws event +listen-im` 长连接 → 判定层（规则优先，
 * 规则没命中且开了 D 档才问模型）→ 生成层（模型中枢的变量，动态生成；
 * 失败回落模板）→ 以本人账号 `dws chat message send` 发回 → 去重/限流/审计。
 *
 * 为什么要"每群一个监听子进程"，而不是 `--kind all-group`：用户只点名了
 * 几个群，没道理把其余全部群的消息也看一遍（少数据、少泄露面）。多个子进程
 * 共享同一个 dws event bus。
 *
 * 事件总线为什么要自己托管：dws 默认会 fork 一个 bus 子进程，但在容器里这个
 * 子进程起不来（`bus child reported startup failure`，/tmp/dws-event-<uid> 从不
 * 出现——fork 被容器运行时挡住），于是 `+listen-im` 一建联就 code=5 退出。
 * dws 为 systemd/k8s 提供了 `event consume ... --foreground`：当前进程直接跑
 * bus、不 fork。所以本服务先用一个真实的群当 anchor 起一条 `--foreground` 总线，
 * 等 /tmp/dws-event-<uid>/*.sock 出现后，再让各群的 `+listen-im` 消费者连上去。
 * 总线是"每身份一条"，多个消费者共用它。
 *
 * 与 dingtalk-bridge/collector.js 同样的现实：事件长连接延迟最低，但历史上
 * 在容器/systemd 下会抖（bus 抖动、锁残留、RPC 超时）。所以由本进程做监督：
 * 总线与消费者异常退出都按指数退避重启，并在每次 reconcile 重新拉起；配置每
 * RECONCILE_MS 重读一次，页面改规则/开关无需重启服务即可生效。
 *
 * 部署：compose.override.yml 的 `dingtalk-monitor` 服务（复用 app 镜像）。
 * 需要挂载 lib/dingtalkMonitor（本服务热挂载源码，不依赖镜像里的 traced 版本）。
 */

import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';
import dns from 'node:dns';
import net from 'node:net';

// 模型中枢走 https（如 api.stepfun.com），该域名解析出不可达的 IPv6 + 建联
// 需要 >1s 的 IPv4。undici（global fetch）的 Happy-Eyeballs 每个地址只试
// 250ms，IPv4 还没建联就被整体放弃 → 「fetch failed」，所有回复掉进模板兜底
// （2026-11-07 故障）。IPv4 优先 + 关掉自动选路，让 connect 直接走 v4。
dns.setDefaultResultOrder('ipv4first');
try {
  net.setDefaultAutoSelectFamily(false);
} catch {
  /* 旧 Node 没有这个 API，忽略 */
}

import {
  loadSettings,
  settingsPath,
  statePath,
  auditPath,
  historyPath,
} from '../../lib/dingtalkMonitor/settings.js';
import {
  normalizeEvent,
  decide,
  buildReply,
  isSelfOrBot,
} from '../../lib/dingtalkMonitor/engine.js';
import {
  blankState,
  loadState,
  saveState,
  pruneState,
  hasHandled,
  markHandled,
  checkLimit,
  recordSend,
  appendAudit,
} from '../../lib/dingtalkMonitor/state.js';
import {
  generateReply,
  judgeReply,
  groupSimilarMessages,
  detectPromiseReply,
  generateFollowUp,
  SILENT_SENTINEL,
  fetchKnowledge,
} from '../../lib/dingtalkMonitor/generate.js';
import { createMcpExecutor } from '../../lib/dingtalkMonitor/mcp.js';

const DWS_PATH = process.env.DWS_PATH || 'dws';
const RECONCILE_MS = Math.max(
  5000,
  parseInt(process.env.MONITOR_RECONCILE_MS || '15000', 10),
);
const SEND_TIMEOUT_MS = Math.max(
  5000,
  parseInt(process.env.MONITOR_SEND_TIMEOUT_MS || '30000', 10),
);
/**
 * 立即回复也要先静默一小会儿：这期间新来的（要回的）消息并入同一批，
 * 且每来一条就重新计时；安静满这么久才一次性分析、分组回复。
 */
const DEBOUNCE_MS = Math.max(
  1000,
  parseInt(process.env.MONITOR_DEBOUNCE_MS || '10000', 10),
);
/** 一批里有多组不同内容时，逐条发送之间的间隔（避免同秒连发被风控）。 */
const BATCH_GAP_MS = Math.max(
  0,
  parseInt(process.env.MONITOR_BATCH_GAP_MS || '2000', 10),
);
/**
 * 答应了「我查一下」之后，多久把结果跟出去。要快到对方觉得是真去查了，
 * 又不能快得像秒回：默认 30s。
 */
const FOLLOWUP_DELAY_MS = Math.max(
  5000,
  parseInt(process.env.MONITOR_FOLLOWUP_DELAY_MS || '30000', 10),
);
/** 承诺判定的粗筛：回复里没有这些字样就根本不必问模型。 */
const PROMISE_HINT_RE =
  /查一下|查查|等下|待会|稍后|回头|找找|看看|问问|告诉你|发你|给你|稍等/;
/** groupId -> 最近消息环形缓冲，给生成层当上下文（存 60 条：当天全部 + 最近 20 的并集可能超过 30） */
const HISTORY_MAX = 60;
const SAVE_DEBOUNCE_MS = 2000;
/** 历史上下文：写入防抖 / 记录保留时长。 */
const HISTORY_SAVE_DEBOUNCE_MS = 3000;
const HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
const BACKOFF_MIN_MS = 5000;
const BACKOFF_MAX_MS = 120000;
// 事件总线（--foreground 托管）。v2 架构：总线锚在「全部群消息」上（rule=all
// 不需要任何目标 id，彻底避开"锚点不是群聊订不上"的问题）；群聊与单聊各用
// 一个消费者订阅（group_all / o2o_all），本地按 conversationId 过滤——
// 不管配了多少个会话，服务端订阅始终只有 2 个，重启也不会引发订阅风暴。
const BUS_EVENT_KEY = 'user_im_message_receive_group_all';
const CONSUMER_KEYS = {
  group: 'user_im_message_receive_group_all',
  single: 'user_im_message_receive_o2o_all',
};
const BUS_WAIT_MS = 8000;
const BUS_POLL_MS = 300;
/** 调试：逐条打印收到的消息摘要（不打印全文，只截 40 字）。 */
const MONITOR_DEBUG_EVENTS = process.env.MONITOR_DEBUG_EVENTS === '1';

let currentConfig = null;
let state = blankState();
let shuttingDown = false;
let loggedDisabled = false;
let saveTimer = null;
/** 只读 MCP 执行器：按配置指纹缓存，配置一改就重建（工具清单缓存 5 分钟在 executor 内部）。 */
let mcpExecutorCache = { key: '', executor: null };
/** 每条回复可用【只读工具】，模型自己决定查不查。关掉或没配好时返回 null。 */
function mcpExecutorFor(cfg) {
  const mcpCfg = cfg?.global?.mcp;
  if (!mcpCfg?.enabled) return null;
  const servers = (mcpCfg.servers || []).filter((s) => s.enabled !== false);
  if (!servers.length) return null;
  const key = JSON.stringify(servers) + `|${mcpCfg.maxCalls}|${mcpCfg.timeoutMs}`;
  if (mcpExecutorCache.key !== key) {
    mcpExecutorCache = {
      key,
      executor: createMcpExecutor({
        servers,
        timeoutMs: mcpCfg.timeoutMs,
        logger: { error: (...args) => log(...args) },
      }),
    };
  }
  return mcpExecutorCache.executor;
}

/** 为一条回复开一份工具预算；连不上/没有工具时返回 null，生成层会退回普通补全。 */
async function buildMcpTurn(cfg) {
  const executor = mcpExecutorFor(cfg);
  if (!executor) return null;
  try {
    const turn = await executor.buildTurn({ maxCalls: cfg.global?.mcp?.maxCalls || 3 });
    if (!turn.tools.length) return null;
    return turn;
  } catch (error) {
    log('MCP 工具准备失败，本条按无工具生成:', error.message || error);
    return null;
  }
}
/** 当前托管的事件总线子进程（--foreground），null 表示未在跑。 */
let busProc = null;
/** 总线重启退避毫秒。 */
let busBackoff = BACKOFF_MIN_MS;
/** 是否已经打过"等待总线就绪"，避免每轮 reconcile 刷屏。 */
let loggedBusWait = false;
/** 本次总线退出是否由我们主动 stopBus 引起（是则不安排重启）。 */
let busStopping = false;
/** 总线当前锚定的规则（写进 health，供页面显示），v2 固定为 'all'。 */
let busAnchor = null;
/** 订阅冷却截止时间戳（服务端限流时告诉我们何时再试，到点前绝不重连）。 */
let busCooldownUntil = 0;
/** 是否已打过"冷却中"日志，避免刷屏。 */
let loggedCooldown = false;
/** 最近一次订阅/监听失败，写进 health.lastError。 */
let busLastError = null;

/** kind ('group'|'single') -> { proc, kind, startedAt, stopped }，v2 每类一个消费者。 */
const consumers = new Map();
/** kind -> 当前重启退避毫秒 */
const backoff = new Map();
/** groupId -> 最近消息环形缓冲，给生成层当上下文 */
const history = new Map();
/** groupId -> { group, items: [{event, matchedRule, judgeUsed, ts}], timer }，待回复的批次 */
const batches = new Map();
/** groupId -> { timer }，答应了「去查」之后等着的承诺跟进 */
const followUps = new Map();
/** workdash 侧承诺台账（promise-keeper）的 ingest 入口；容器网里默认指向 app 服务。 */
const PROMISE_INGEST_URL =
  process.env.WORKDASH_INGEST_URL || 'http://workdash:3001/api/promise-keeper/ingest';

/**
 * 往 workdash 承诺台账投一条候选（fire-and-forget）。台账那边自己粗筛 +
 * 判定 + 去重，这里永远不等待、不抛错——承诺抽取绝不能影响回复链路。
 */
function postPromise(payload) {
  fetch(PROMISE_INGEST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  }).catch((error) =>
    log('承诺台账 ingest 失败（忽略）:', error.message || error),
  );
}

/** 最近由监控发出的回复原文 -> 时间；用来认出事件总线里的「自动回复回声」，别把它当本人手动回复。 */
const recentlySent = new Map();

function log(...args) {
  console.log(`[monitor] ${new Date().toISOString()}`, ...args);
}

function truncate(text, max = 60) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * dws 在收到 SIGTERM 时会往 stderr 打印一段
 * `{"error":{"category":"internal","code":143,"message":"process interrupted by
 * terminated"}}` 的 JSON——属于正常退出噪声。这里把整段折叠掉，其余照常逐行输出
 * （真正的错误如 code=5 的总线故障仍会完整保留）。
 */
function makeLineLogger(prefix) {
  const countBraces = (s, ch) => s.split(ch).length - 1;
  let block = null;
  let depth = 0;
  return (line) => {
    if (block !== null) {
      block.push(line);
      depth += countBraces(line, '{') - countBraces(line, '}');
      if (depth <= 0) {
        const text = block.join('\n');
        if (!/process interrupted by terminated|"code":\s*143/.test(text)) {
          for (const l of block) log(`${prefix}${l}`);
        }
        block = null;
        depth = 0;
      }
      return;
    }
    const t = line.trim();
    if (t.startsWith('{')) {
      const d = countBraces(line, '{') - countBraces(line, '}');
      if (d <= 0) {
        log(`${prefix}${line}`);
        return;
      }
      block = [line];
      depth = d;
      return;
    }
    if (t) log(`${prefix}${line}`);
  };
}

function dwsEnv() {
  return { ...process.env, HOME: process.env.HOME || '/root' };
}

function remember(groupId, event, { auto = false } = {}) {
  const buf = history.get(groupId) || [];
  buf.push({
    sender: event.sender,
    content: event.content,
    ts: Date.now(),
    // auto:true = 这条不是本人手打的（自己发出的自动回复/事件回声/bot），
    // 只用于去重和防重复回复，不进提示词当"事实"。
    ...(auto ? { auto: true } : {}),
  });
  while (buf.length > HISTORY_MAX) buf.shift();
  history.set(groupId, buf);
  scheduleHistorySave();
  return buf;
}

/**
 * 把监控自己发出的回复也写进历史。没有这条，模型只看得到对方说了什么，
 * 不知道之前已经（以张三身份）回过什么——表现为"失忆"、接不上上文。
 */
function noteSentReply(text) {
  const key = String(text || '').trim();
  if (!key) return;
  const now = Date.now();
  recentlySent.set(key, now);
  // 条目按同一条时间线淘汰，避免「留档留存」和「回声窗口」两套时长打架。
  for (const [k, at] of recentlySent) {
    if (now - at > SENT_ECHO_TTL_MS) recentlySent.delete(k);
  }
  // 落盘：进程重启后内存里的窗口就没了，回声再来一次又会被误认成本人发言。
  if (state && state.sentEchoes && typeof state.sentEchoes === 'object') {
    state.sentEchoes[key] = now;
    scheduleSaveState();
  }
}

/** 我们自己发出的文本留档多久：事件总线的回声可能延后很久（重连会重放）。 */
const SENT_ECHO_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 事件总线会把我们刚发的回复也回推一条；它不是「本人手动回复」，不能用来取消批次。
 *
 * 窗口必须够长：承诺跟进是延后发送的，回声在重连重放时会晚到几十分钟甚至更久，
 * 而 2 分钟的窗口一过，AI 用本人账号发的话就会被当成「本人手打」——11-13 那批
 * 「承诺-帮对方查找…」假任务就是这么来的。
 */
function isOwnAutoEcho(content) {
  const at = recentlySent.get(String(content || '').trim());
  return Boolean(at && Date.now() - at < SENT_ECHO_TTL_MS);
}

/**
 * 把监控自己发出的回复也写进历史。没有这条，模型只看得到对方说了什么，
 * 不知道之前已经（以张三身份）回过什么——表现为"失忆"、接不上上文。
 */
function rememberOwnReply(groupId, text) {
  if (!text) return;
  noteSentReply(text);
  const buf = history.get(groupId) || [];
  // auto:true 表示这是监控发出的，不是本人手动发的——风格学习会跳过它。
  buf.push({ sender: '张三', content: String(text), ts: Date.now(), auto: true });
  while (buf.length > HISTORY_MAX) buf.shift();
  history.set(groupId, buf);
  scheduleHistorySave();
}

// ─────────────── 历史持久化（重启不丢记忆） ───────────────

let historySaveTimer = null;

function scheduleHistorySave() {
  if (historySaveTimer) return;
  historySaveTimer = setTimeout(() => {
    historySaveTimer = null;
    saveHistory().catch((error) => log('保存历史失败:', error.message || error));
  }, HISTORY_SAVE_DEBOUNCE_MS);
}

async function saveHistory() {
  const file = historyPath();
  if (!file) return;
  const groups = {};
  for (const [groupId, buf] of history) {
    if (Array.isArray(buf) && buf.length) groups[groupId] = buf;
  }
  await fsp.writeFile(
    file,
    JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), groups }, null, 2),
    'utf8',
  );
}

async function loadHistory() {
  const file = historyPath();
  if (!file) return;
  try {
    const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    const groups = raw?.groups || {};
    // 老版本记录的历史里没有 auto 标记，监控早期自己发的回复会被当成
    // 「本人原话」进风格样本，导致模型学自己的口头禅（句句"呗"）。
    // 这里用审计日志里的 replyText 反查，把历史中的自动回复补上 auto 标记。
    const autoTexts = await getAutoReplyTexts();
    const cutoff = Date.now() - HISTORY_TTL_MS;
    let marked = 0;
    for (const [groupId, buf] of Object.entries(groups)) {
      if (!Array.isArray(buf)) continue;
      // 超过 24 小时的旧记录不进上下文，避免拿几天前的话接现在的茬。
      const fresh = buf
        .filter((m) => m && typeof m.ts === 'number' && m.ts >= cutoff)
        .map((m) => {
          if (m.auto || !autoTexts.has(String(m.content || '').trim())) return m;
          marked += 1;
          return { ...m, auto: true };
        });
      if (fresh.length) history.set(groupId, fresh);
    }
    log(`已加载聊天历史 ${history.size} 个会话${marked ? `（补标记自动回复 ${marked} 条）` : ''}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') log('读取历史失败（按空历史继续）:', error.message || error);
  }
}

/** 审计日志里所有"已发出"的回复文案，用于给历史里的自动回复补 auto 标记。 */
async function readAuditReplyTexts() {
  const set = new Set();
  try {
    const file = auditPath();
    if (!file) return set;
    const raw = await fsp.readFile(file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec?.status === 'sent' && rec.replyText) set.add(String(rec.replyText).trim());
      } catch {
        /* 单行坏了不影响整体 */
      }
    }
  } catch {
    /* 没有审计文件就不补标记 */
  }
  return set;
}

// 自动回复文案集合：既用来给历史补 auto 标记，也用来把记忆里"自己发的话"过滤掉。
// 缓存 60 秒，避免每条消息都读一遍审计文件。
let autoReplyTexts = new Set();
let autoReplyTextsAt = 0;
async function getAutoReplyTexts() {
  if (Date.now() - autoReplyTextsAt < 60000 && autoReplyTexts.size) return autoReplyTexts;
  autoReplyTexts = await readAuditReplyTexts();
  autoReplyTextsAt = Date.now();
  return autoReplyTexts;
}

// ─────────────────────────── 配置 ───────────────────────────

async function reloadConfig() {
  try {
    currentConfig = await loadSettings();
  } catch (error) {
    log('读取配置失败:', error.message || error);
  }
}

// ─────────────────────────── 状态持久化 ───────────────────────────

function scheduleSaveState() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      pruneState(state);
      await saveState(statePath(), state);
    } catch (error) {
      log('保存状态失败:', error.message || error);
    }
  }, SAVE_DEBOUNCE_MS);
}

async function audit(entry) {
  if (currentConfig?.global?.audit === false) return;
  await appendAudit(auditPath(), entry);
}

/** 把"配置里启用的会话"和心跳写进 state，供状态页读取。 */
function publishRuntime() {
  const cfg = currentConfig;
  state.listeners = (cfg?.groups || [])
    .filter((g) => g.enabled)
    .map((g) => ({ id: g.id, name: g.name, type: g.type || null }));
  state.heartbeat = Date.now();
  state.health = {
    busReady: Boolean(busProc) && busReady(),
    anchor: busAnchor || null,
    consumers: [...consumers.keys()],
    cooldownUntil: busCooldownUntil || null,
    lastError: busLastError || null,
  };
}

// ─────────────────────────── 事件总线（--foreground 托管） ───────────────────────────

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** dws 的本地总线 socket 目录：$TMPDIR/dws-event-<uid>（TMPDIR 默认 /tmp）。 */
function busSocketDir() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return join(tmpdir(), `dws-event-${uid}`);
}

/** 总线是否已就绪：socket 目录里出现了 *.sock。 */
function busReady() {
  try {
    return readdirSync(busSocketDir()).some((name) => name.endsWith('.sock'));
  } catch {
    return false;
  }
}

/**
 * 扫一遍 dws 的原始输出，捕捉"订阅冷却"和"订阅失败"两类线索，写进 health。
 * 冷却截止时间来自服务端（next_retry_at / retry_after_seconds），到点前绝不重连，
 * 否则每轮 reconcile 都去试订阅，只会把冷却越推越远。
 */
function noteBusOutput(text) {
  if (!text) return;
  let changed = false;

  const nextRetry = text.match(/"next_retry_at"\s*:\s*"([^"]+)"/);
  if (nextRetry) {
    const ms = Date.parse(nextRetry[1]);
    if (Number.isFinite(ms) && ms > busCooldownUntil) {
      busCooldownUntil = ms;
      changed = true;
      log(`订阅冷却：${nextRetry[1]} 前不再重连`);
    }
  }
  const retrySec = text.match(/"retry_after_seconds"\s*:\s*(\d+)/);
  if (retrySec) {
    const ms = Date.now() + Number(retrySec[1]) * 1000;
    if (ms > busCooldownUntil) {
      busCooldownUntil = ms;
      changed = true;
    }
  }

  let message = null;
  if (/subscription attempt cooldown/i.test(text)) {
    message = '订阅被钉钉服务端限流冷却中，到点会自动重试。';
  } else if (/registerToEventCenter failed|personal_subscription_unknown/i.test(text)) {
    message = '订阅被钉钉控制面拒绝，稍后自动重试。';
  }
  if (message && (!busLastError || busLastError.message !== message)) {
    busLastError = { ts: Date.now(), where: 'bus', message, retryAt: busCooldownUntil || null };
    changed = true;
  }

  if (changed) scheduleSaveState();
}

/**
 * 用 --foreground 起一条本地事件总线。锚点用「全部群消息」(rule=all)，
 * 不需要任何目标 id —— 也就不存在"锚点订不上"的问题。锚点订阅只负责把
 * 总线跑起来；群聊/单聊消费者随后连上同一条总线，各自复用/创建订阅。
 */
function startBus() {
  if (busProc || shuttingDown) return;
  const args = ['event', 'consume', BUS_EVENT_KEY, '--rule', 'all', '--foreground'];
  let proc;
  try {
    proc = spawn(DWS_PATH, args, { env: dwsEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    log('启动事件总线失败:', error.message || error);
    scheduleBusRestart();
    return;
  }
  busProc = proc;
  busAnchor = 'all';
  log(`事件总线已启动 anchor=${BUS_EVENT_KEY} pid=${proc.pid}`);

  const pump = makeLineLogger('[bus] ');
  const onData = (chunk) => {
    const text = chunk.toString();
    noteBusOutput(text);
    for (const line of text.split('\n')) pump(line);
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', (error) => log('事件总线进程错误:', error.message || error));
  proc.on('exit', (code, signal) => {
    const intentional = busStopping;
    busStopping = false;
    if (busProc === proc) busProc = null;
    log(`事件总线退出 code=${code} signal=${signal}`);
    if (shuttingDown || intentional) return;
    // 总线意外没了，挂在上面的消费者都会断；全部停掉，等总线回来再重建。
    for (const kind of [...consumers.keys()]) stopConsumer(kind);
    scheduleBusRestart();
  });
}

function scheduleBusRestart() {
  if (shuttingDown) return;
  // 若处于订阅冷却期，直接等到冷却结束再说，别去撞服务端限流。
  const wait = Math.max(busBackoff, busCooldownUntil - Date.now());
  busBackoff = Math.min(busBackoff * 2, BACKOFF_MAX_MS);
  setTimeout(() => {
    if (!shuttingDown) {
      reconcile().catch((error) => log('总线重连 reconcile 失败:', error.message || error));
    }
  }, Math.max(1000, wait));
}

function stopBus() {
  if (!busProc) return;
  const proc = busProc;
  busStopping = true;
  busProc = null;
  busAnchor = null;
  try {
    // SIGTERM 让 dws 自己清理 anchor 订阅。
    proc.kill('SIGTERM');
  } catch {
    /* ignore */
  }
}

async function waitForBus(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (busReady()) return true;
    await delay(BUS_POLL_MS);
  }
  return busReady();
}

// ─────────────────────────── 消费子进程（按类） ───────────────────────────

/**
 * 启动一类消息的消费者。v2：不再按会话各起一个监听（那会有 N 个服务端订阅，
 * 一旦重启就变成订阅风暴），而是群聊/单聊各一个消费者收「全部」消息，
 * 本地按 conversationId 过滤。服务端订阅恒定 ≤2 个。
 */
function startConsumer(kind) {
  const key = CONSUMER_KEYS[kind];
  if (!key || consumers.has(kind)) return;
  let proc;
  try {
    proc = spawn(DWS_PATH, ['event', 'consume', key, '--rule', 'all'], {
      env: dwsEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    log(`启动${kind === 'single' ? '单聊' : '群聊'}消费者失败:`, error.message || error);
    scheduleRestart(kind);
    return;
  }

  const entry = { proc, kind, startedAt: Date.now(), stopped: false };
  consumers.set(kind, entry);
  log(`消费者已启动 kind=${kind} key=${key} pid=${proc.pid}`);

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    handleLine(kind, line).catch((error) =>
      log('处理事件失败:', error.message || error),
    );
  });

  let stderrBuf = '';
  const emit = makeLineLogger(`[${kind}] `);
  proc.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString();
    let idx;
    while ((idx = stderrBuf.indexOf('\n')) >= 0) {
      const line = stderrBuf.slice(0, idx);
      stderrBuf = stderrBuf.slice(idx + 1);
      if (!line.trim()) continue;
      noteBusOutput(line);
      // 建联成功即重置退避。
      if (/\[event\]\s+(ready|subscription)/.test(line)) {
        backoff.set(kind, BACKOFF_MIN_MS);
      }
      emit(line);
    }
  });

  proc.on('error', (error) => {
    log(`消费者进程错误 kind=${kind}:`, error.message || error);
  });

  proc.on('exit', (code, signal) => {
    if (entry.stopped) return;
    consumers.delete(kind);
    log(`消费者退出 kind=${kind} code=${code} signal=${signal}`);
    scheduleRestart(kind);
  });
}

function scheduleRestart(kind) {
  if (shuttingDown) return;
  const wait = backoff.get(kind) || BACKOFF_MIN_MS;
  backoff.set(kind, Math.min(wait * 2, BACKOFF_MAX_MS));
  // 必须传数字：曾经误传了 delay 函数本身，ToNumber 得到 NaN → setTimeout 当成
  // 0ms，消费者循环失败时会变成热重试，把 CPU 和 dws 限额一起打满。
  setTimeout(() => {
    if (!shuttingDown) {
      reconcile().catch((e) => log('重连 reconcile 失败:', e.message || e));
    }
  }, Math.max(1000, wait));
}

function stopConsumer(kind) {
  const entry = consumers.get(kind);
  if (!entry) return;
  entry.stopped = true;
  consumers.delete(kind);
  try {
    // SIGTERM 让 dws 自己清理订阅；绝不用 SIGKILL（会跳过清理）。
    entry.proc.kill('SIGTERM');
  } catch {
    /* ignore */
  }
}

async function reconcile() {
  await reloadConfig();
  const cfg = currentConfig;
  if (!cfg) return;

  if (!cfg.enabled) {
    if (consumers.size) {
      log('监视已禁用，停止全部消费者');
      for (const kind of [...consumers.keys()]) stopConsumer(kind);
    }
    if (busProc) {
      log('监视已禁用，停止事件总线');
      stopBus();
    }
    if (!consumers.size && !busProc && !loggedDisabled) {
      log('监视已禁用，空转等待（改配置后自动生效）');
      loggedDisabled = true;
    }
    publishRuntime();
    scheduleSaveState();
    return;
  }
  loggedDisabled = false;

  const desired = cfg.groups.filter((g) => g.enabled);

  // 开了总开关但没启用任何会话：停总线与消费者，空转。
  if (desired.length === 0) {
    for (const kind of [...consumers.keys()]) stopConsumer(kind);
    if (busProc) {
      log('没有启用的会话，停止事件总线');
      stopBus();
    }
    publishRuntime();
    scheduleSaveState();
    return;
  }

  // 订阅冷却期内绝不重连：服务端已经明确让我们等到 next_retry_at。
  // 越早重试，冷却窗口只会被推得越远。
  if (!busProc && Date.now() < busCooldownUntil) {
    if (!loggedCooldown) {
      log(`订阅冷却中，${new Date(busCooldownUntil).toISOString()} 前不重连`);
      loggedCooldown = true;
    }
    publishRuntime();
    scheduleSaveState();
    return;
  }
  if (Date.now() >= busCooldownUntil) loggedCooldown = false;

  // 先保证事件总线在跑（容器里 bus 子进程 fork 起不来，改用 --foreground 托管）。
  if (!busProc && !busReady()) {
    startBus();
  }
  if (!busReady()) {
    const ok = await waitForBus(BUS_WAIT_MS);
    if (!ok) {
      if (!loggedBusWait) {
        log('事件总线尚未就绪，稍后重试（无需干预）');
        loggedBusWait = true;
      }
      publishRuntime();
      scheduleSaveState();
      return;
    }
  }
  if (loggedBusWait) {
    log('事件总线已就绪');
    loggedBusWait = false;
  }
  busBackoff = BACKOFF_MIN_MS;
  busCooldownUntil = 0;
  loggedCooldown = false;
  busLastError = null;

  // 需要哪些类。类型未知（旧配置没存 type）时两种都收，宁可多收不能漏；
  // 收到不相关的消息会在 handleLine 里按 conversationId 直接丢弃。
  const needSingle = desired.some((g) => g.type === 'single' || g.type == null);
  const needGroup = desired.some((g) => g.type !== 'single');

  for (const kind of [...consumers.keys()]) {
    const need = kind === 'single' ? needSingle : needGroup;
    if (!need) {
      log(`不再需要${kind === 'single' ? '单聊' : '群聊'}消费者，停止`);
      stopConsumer(kind);
    }
  }
  if (needGroup && !consumers.has('group')) startConsumer('group');
  if (needSingle && !consumers.has('single')) startConsumer('single');

  publishRuntime();
  scheduleSaveState();
}

// ─────────────────────────── 发送 ───────────────────────────

function sendMessage(conversationId, text, idempotencyKey) {
  return new Promise((resolve) => {
    const args = [
      'chat',
      'message',
      'send',
      '--conversation-id',
      conversationId,
      '--content',
      text,
    ];
    if (currentConfig?.global?.aiTag === false) args.push('--ai-tag=false');
    // 幂等键让同一 message_id 在 24h 内不会重复发送，是防重发的第二道闸。
    if (idempotencyKey) args.push('--idempotency-key', idempotencyKey);

    let proc;
    try {
      proc = spawn(DWS_PATH, args, { env: dwsEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: error.message || String(error) });
      return;
    }

    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      resolve({ ok: false, error: 'timeout' });
    }, SEND_TIMEOUT_MS);

    proc.stdout.on('data', (d) => {
      out += d.toString();
    });
    proc.stderr.on('data', (d) => {
      err += d.toString();
    });
    proc.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: error.message || String(error) });
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        error: code === 0 ? null : err.trim() || `exit ${code}`,
        out: out.trim(),
      });
    });
  });
}

// ─────────────────────────── 事件处理 ───────────────────────────

async function handleLine(kind, line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let raw;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    log('跳过非 JSON 事件行:', truncate(trimmed, 120));
    return;
  }

  // 真实结构（2026-10-16 抓包确认）：
  //   envelope.data(JSON 字符串) → { audit, deliveredAt, payload: { body: {…字段…} } }
  // 字段在 payload.payload.body 下：openConversationId / sender / content / openMessageId …
  // 这里逐层拆；保留对其他包裹键的兼容。
  let payload = raw;
  if (typeof raw?.data === 'string') {
    try {
      payload = JSON.parse(raw.data);
    } catch {
      log('跳过 data 解析失败的事件行:', truncate(trimmed, 120));
      return;
    }
  } else if (raw?.data && typeof raw?.data === 'object') {
    payload = raw.data;
  }
  const inner = [
    payload?.payload?.body,
    payload?.body,
    payload?.message,
    payload?.msg,
    payload?.imMessage,
  ].find((v) => v && typeof v === 'object' && !Array.isArray(v));
  if (inner) payload = inner;

  const event = normalizeEvent(payload);
  if (!event) {
    if (MONITOR_DEBUG_EVENTS) {
      // 完整打出来（限 6000 字）：负载字段名与预期不一致时，靠它校准 normalizeEvent。
      log(`[debug] 无法解析的事件 kind=${kind}:`, String(trimmed).slice(0, 6000));
    }
    return;
  }
  if (MONITOR_DEBUG_EVENTS) {
    log(
      `[debug] 事件 kind=${kind} conv=${event.conversationId} from=${event.sender || '?'}:`,
      truncate(event.content, 40),
    );
  }

  const cfg = currentConfig;
  if (!cfg?.enabled) return;

  const group = cfg.groups.find((g) => g.id === event.conversationId);
  if (!group || !group.enabled) return;

  // 无论是否回复，都进上下文缓冲（生成层需要上文）。
  // 自己发出的消息（含自动回复的事件回声）只记为 auto：它只能当"已处理"凭据，
  // 否则模型会把自己编的旧回复当成实情，一遍遍加码（「生物三张」就是这么来的）。
  const loop = isSelfOrBot(event, cfg.global);
  const buf = remember(group.id, event, { auto: Boolean(loop.skip) });

  // 只有本人真的手打了一条，才该取消等待中的批次。
  // ai-sent（钉钉标的「AI 代发」）和 bot:* 只是群里的噪音：
  // 2026-11-25「Chrome 离线小恐龙国家集训队」里另一套人格 AI 借着
  // 胡钦泓Rex 的账号每两秒发一条（[凛]/[彩叶]/[Asya]/[超天酱]），
  // 旧代码把这些也算成 self-replied，7 个批次被取消 6 个，监控基本不回话。
  const manualSelfReply =
    loop.reason === 'self-open-id' || loop.reason === 'self-name';

  if (loop.skip) {
    // 本人在等待窗口里手动回了 → 这一批自动回复全部取消。
    // 监控自己刚发的回复会被事件总线回推一条，那不是手动回复，不能取消。
    if (manualSelfReply && !isOwnAutoEcho(event.content)) {
      await cancelBatch(group.id, 'self-replied');
      // 本人手打的话里可能有随口应下的承诺（「我回头发你」「下周给你」）
      // → 投给承诺台账；那边的判定器自己分辨真假承诺。
      // 会话上下文一起带上：单聊对方就是会话对象，群聊取最近的非本人发言人。
      if (manualSelfReply) {
        const selfNameSet = new Set(
          [...(cfg.global?.selfNames || []), '张三'].filter(Boolean),
        );
        const recentSpeaker = [...buf]
          .reverse()
          .find(
            (m) =>
              m && !m.auto &&
              !selfNameSet.has(String(m.sender || '').trim()),
          )?.sender;
        postPromise({
          source: 'chat',
          speaker: event.sender,
          content: event.content,
          conversationId: group.id,
          conversationTitle: group.name,
          sourceRef: event.messageId,
          occurredAt: event.createTime || new Date().toISOString(),
          isSingle: group.type === 'single',
          otherPartyHint: recentSpeaker || '',
        });
      }
    }
    log(`跳过（${loop.reason}）${event.sender}: ${truncate(event.content)}`);
    return;
  }

  if (hasHandled(state, event.messageId)) return;

  const decision = decide(group, event, cfg.global);
  let matchedRule = decision.matchedRule;
  let judgeUsed = false;

  if (!decision.match && decision.needsLlm) {
    const judged = await judgeReply({
      event,
      group,
      modelVariable: cfg.model?.variable,
      prompt: group.decision?.llmJudge?.prompt,
      history: buf.slice(0, -1),
    });
    judgeUsed = true;
    if (!judged) {
      // 判为不需要回：记一笔，便于排查"为什么没回"。
      await audit({
        ts: new Date().toISOString(),
        status: 'judged-no',
        groupId: group.id,
        groupName: group.name,
        messageId: event.messageId,
        sender: event.sender,
        content: event.content.slice(0, 500),
      });
      return;
    }
  } else if (!decision.match) {
    return;
  }

  // 立即标记已处理：即使随后发送失败，也不重复回。
  markHandled(state, event.messageId);
  scheduleSaveState();

  // 不立刻回复，先入批：立即模式静默 10s（每来一条要回的新消息就重新计时），
  // 延时模式用配置的延时。到期后一次性看整批、按语义分组逐组回复。
  enqueueBatch(group, {
    event,
    matchedRule,
    judgeUsed,
    ts: buf[buf.length - 1]?.ts || Date.now(),
  });
}

/**
 * 一条「要回」的消息进批。同一会话只有一个批次；新消息把静默计时重新拨满。
 */
function enqueueBatch(group, item) {
  let batch = batches.get(group.id);
  if (!batch) {
    batch = { group, items: [], timer: null };
    batches.set(group.id, batch);
  }
  batch.group = group;
  batch.items.push(item);
  if (batch.timer) clearTimeout(batch.timer);
  const waitMs = batchWaitMs(group);
  batch.timer = setTimeout(() => {
    flushBatch(group.id).catch((error) =>
      log('处理消息批次失败:', error.message || error),
    );
  }, waitMs);
  log(
    `入批 ${group.name}（${batch.items.length} 条，${Math.round(waitMs / 1000)}s 后处理）：${truncate(item.event.content, 30)}`,
  );
}

/** 立即模式 = 10s 静默；延时模式 = 配置的延时（0 也退回 10s）。 */
function batchWaitMs(group) {
  const timing = group?.timing || {};
  const seconds = Number(timing.delaySeconds) || 0;
  if (timing.mode === 'delayed' && seconds > 0) return seconds * 1000;
  return DEBOUNCE_MS;
}

/** 本人在窗口里手动回了消息 → 整批（还没发的）全部取消。 */
async function cancelBatch(groupId, reason) {
  const batch = batches.get(groupId);
  if (!batch) return;
  batches.delete(groupId);
  if (batch.timer) clearTimeout(batch.timer);
  const first = batch.items[0];
  log(`取消待回复批次（${reason}）${batch.group.name}: ${batch.items.length} 条`);
  await audit({
    ts: new Date().toISOString(),
    status: 'cancelled',
    reason,
    groupId,
    groupName: batch.group.name,
    messageId: first?.event?.messageId,
    sender: first?.event?.sender,
    content: String(first?.event?.content || '').slice(0, 500),
    batchSize: batch.items.length,
  });
  scheduleSaveState();
}

/**
 * 批次到期：先按「相邻且语义相近」分组，再对每组生成一条回复。
 * A、B、A 是 3 组；A、A、B 是 2 组（相邻的 A 合并）。
 */
async function flushBatch(groupId) {
  const batch = batches.get(groupId);
  if (!batch) return;
  batches.delete(groupId);
  if (batch.timer) clearTimeout(batch.timer);
  if (shuttingDown) return;

  const cfg = currentConfig;
  if (!cfg?.enabled) return;
  const group = cfg.groups.find((g) => g.id === groupId) || batch.group;
  if (!group || !group.enabled) return;

  const items = batch.items.filter((item) => item?.event);
  if (!items.length) return;

  const triggerTs = items[0].ts;
  if (selfRepliedSince(groupId, triggerTs)) {
    await audit({
      ts: new Date().toISOString(),
      status: 'cancelled',
      reason: 'self-replied',
      groupId,
      groupName: group.name,
      messageId: items[0].event.messageId,
      sender: items[0].event.sender,
      content: String(items[0].event.content || '').slice(0, 500),
      batchSize: items.length,
    });
    scheduleSaveState();
    return;
  }

  const events = items.map((item) => item.event);
  const groups = await groupSimilarMessages(events, {
    modelVariable: cfg.model?.variable,
  });
  log(`批次到期 ${group.name}: ${items.length} 条 → ${groups.length} 组`);

  for (let gi = 0; gi < groups.length; gi += 1) {
    if (shuttingDown || !currentConfig?.enabled) return;
    // 组与组之间隔 2s，避免同一秒连发多条被风控，也更像真人。
    if (gi > 0 && BATCH_GAP_MS > 0) await delay(BATCH_GAP_MS);
    if (selfRepliedSince(groupId, triggerTs)) {
      await audit({
        ts: new Date().toISOString(),
        status: 'cancelled',
        reason: 'self-replied',
        groupId,
        groupName: group.name,
        messageId: items[0].event.messageId,
        sender: items[0].event.sender,
        content: String(items[0].event.content || '').slice(0, 500),
        batchSize: items.length,
        batchRemaining: groups.length - gi,
      });
      scheduleSaveState();
      return;
    }
    const groupItems = groups[gi].map((i) => items[i]).filter(Boolean);
    if (!groupItems.length) continue;
    const outcome = await replyToBatchGroup(group, groupItems, cfg);
    if (outcome === 'stop') return;
  }
}

/**
 * 回一批里的一组。多条相近消息合成一个「事件」去生成，只发一条。
 * 返回 'sent' | 'skipped' | 'stop'（stop = 限流/配置关闭，整批别再发了）。
 */
async function replyToBatchGroup(group, items, cfg) {
  const first = items[0];
  const events = items.map((item) => item.event);
  const event =
    events.length === 1
      ? events[0]
      : {
          ...events[0],
          content: events
            .map((e) => `「${e.sender || '某人'}」：${e.content}`)
            .join('\n'),
        };

  const limit = checkLimit(state, group.limits);
  if (!limit.ok) {
    await audit({
      ts: new Date().toISOString(),
      status: 'rate-limited',
      reason: limit.reason,
      groupId: group.id,
      groupName: group.name,
      messageId: first.event.messageId,
      sender: first.event.sender,
      usedHour: limit.usedHour,
      usedDay: limit.usedDay,
      batchSize: events.length,
    });
    scheduleSaveState();
    return 'stop';
  }

  const combined = events.map((e) => e.content).join('\n');
  // 问作业/课程/课时，额外带上云谷的任务关键词：否则语义检索容易只捞到
  // 聊天记录（还可能是自己以前的回复），而漏掉真正的作业清单页。
  const asksSchoolwork = /作业|任务|课表|课程|上课|考试|要交|截止|几点/.test(
    combined,
  );
  const knowledgeQuery = [
    event.sender,
    combined,
    asksSchoolwork ? '云谷 作业 任务 待办 课程表' : '',
  ]
    .filter(Boolean)
    .join(' ')
    .trim();
  const exclude = await getAutoReplyTexts();
  let knowledge = '';
  if (group.reply?.useKnowledge) {
    const blocks = [];
    
    blocks.push(await fetchKnowledge(knowledgeQuery, { exclude }));
    knowledge = blocks.filter(Boolean).join('\n');
  }

  const buf = history.get(group.id) || [];
  const mcpTurn = await buildMcpTurn(cfg);
  const reply = await buildReply({
    event,
    group,
    globalCfg: cfg.global,
    matchedRule: first.matchedRule,
    generate: ({ event: ev, group: g }) =>
      generateReply({
        event: ev,
        group: g,
        modelVariable: cfg.model?.variable,
        history: buf,
        knowledge,
        uncertainSkip: cfg.global?.uncertainSkip !== false,
        selfNames: cfg.global?.selfNames || [],
        styleProfile: cfg.global?.styleProfile || '',
        mcp: mcpTurn,
        batch:
          events.length > 1
            ? {
                count: events.length,
                senders: [...new Set(events.map((e) => e.sender).filter(Boolean))],
              }
            : null,
      }),
  });

  if (!reply.text) {
    await audit({
      ts: new Date().toISOString(),
      status: 'empty-reply',
      source: reply.source,
      groupId: group.id,
      groupName: group.name,
      messageId: first.event.messageId,
      batchSize: events.length,
    });
    scheduleSaveState();
    return 'skipped';
  }

  // 模型自认拿不准（要张三本人确认、上下文里没有答案）→ 沉默，不乱答。
  if (
    reply.source === 'llm' &&
    String(reply.text).trim().toUpperCase() === SILENT_SENTINEL
  ) {
    log(`跳过（模型拿不准，不乱答）${group.name}: ${truncate(event.content)}`);
    await audit({
      ts: new Date().toISOString(),
      status: 'uncertain-skipped',
      reason: 'model-unsure',
      groupId: group.id,
      groupName: group.name,
      messageId: first.event.messageId,
      sender: first.event.sender,
      content: String(event.content || '').slice(0, 500),
      batchSize: events.length,
    });
    scheduleSaveState();
    return 'skipped';
  }

  const sent = await deliverReply(group, event, reply, {
    matchedRule: first.matchedRule,
    judgeUsed: first.judgeUsed,
    triggerTs: first.ts,
    batchSize: events.length,
    batchIds: events.map((e) => e.messageId),
    mcpTools: mcpTurn?.used || [],
  });
  return sent ? 'sent' : 'stop';
}

/**
 * 触发之后，该会话里是否已经出现过「我」的消息（手机手动回的、或另一条
 * 自动回复已经发出去了）。有就不该再发延迟中的这条，避免画蛇添足。
 */
function selfRepliedSince(groupId, sinceTs, { includeAuto = false } = {}) {
  if (!sinceTs) return false;
  const selfNames = new Set(
    [...(currentConfig?.global?.selfNames || []), '张三'].filter(Boolean),
  );
  const buf = history.get(groupId) || [];
  return buf.some(
    (m) =>
      m &&
      m.ts > sinceTs &&
      selfNames.has(String(m.sender || '').trim()) &&
      // 默认只认「本人手动回复」；监控自己发的回复（auto:true）在批量里
      // 会一条接一条地发，不能被当成用户插话而把后面的组全取消。
      (includeAuto || !m.auto),
  );
}

async function deliverReply(group, event, reply, meta) {
  if (shuttingDown || !currentConfig?.enabled) return false;

  // 用户在延迟窗口里已经自己回了 → 取消这条自动回复。
  if (meta?.triggerTs && selfRepliedSince(group.id, meta.triggerTs)) {
    log(`取消自动回复（期间已自己回复过）${group.name}`);
    await audit({
      ts: new Date().toISOString(),
      status: 'cancelled',
      reason: 'self-replied',
      groupId: group.id,
      groupName: group.name,
      messageId: event.messageId,
      sender: event.sender,
      content: event.content.slice(0, 500),
      plannedReply: reply.text,
      batchSize: meta?.batchSize || 1,
    });
    scheduleSaveState();
    return false;
  }

  const traceId = `${event.messageId || 'msg'}-${Date.now().toString(36)}`;
  const result = await sendMessage(group.id, reply.text, event.messageId);

  if (result.ok) {
    recordSend(state);
    // 自己发出的回复也进上下文，模型才知道之前回过什么。
    rememberOwnReply(group.id, reply.text);
    // 答应了「去查/等下回你」这类自己能完成的事 → 安排跟进，把结果真的发出去。
    maybeScheduleFollowUp(group, event, reply);
  }
  await audit({
    ts: new Date().toISOString(),
    traceId,
    status: result.ok ? 'sent' : 'send-failed',
    groupId: group.id,
    groupName: group.name,
    messageId: event.messageId,
    sender: event.sender,
    content: event.content.slice(0, 500),
    matchedRule: meta?.matchedRule?.type || null,
    judgeUsed: Boolean(meta?.judgeUsed),
    replySource: reply.source,
    replyText: reply.text,
    error: result.error || null,
    batchSize: meta?.batchSize || 1,
    batchIds: meta?.batchIds || null,
    ...(meta?.mcpTools?.length ? { mcpTools: meta.mcpTools } : {}),
  });
  scheduleSaveState();
  log(
    result.ok
      ? `已回复 ${group.name}: ${truncate(reply.text)}`
      : `发送失败 ${group.name}: ${result.error}`,
  );
  return result.ok;
}

/**
 * 回复发出去之后，看它是不是承诺了自己能完成的事。
 * 先用字面粗筛（省调用），命中了再让模型判定；判定在发送之后异步跑，
 * 不拖慢回复本身。
 */
function maybeScheduleFollowUp(group, event, reply) {
  try {
    if (reply.source !== 'llm') return;
    const text = String(reply.text || '').trim();
    if (!text || text.toUpperCase() === SILENT_SENTINEL) return;
    // 兜底模板（【自动回复】…稍后回复你～）或模型照抄模板的话不算承诺——
    // 模板自带「稍后」「回复你」，会被粗筛和判定器误判成「承诺-回复你的消息」。
    if (text.startsWith('【自动回复】')) return;
    if (!PROMISE_HINT_RE.test(text)) return;
    const sourceRef = `ai-${event.messageId || `${Date.now().toString(36)}`}`;
    detectPromiseReply({
      replyText: text,
      modelVariable: currentConfig?.model?.variable,
      question: event.content,
    })
      .then((verdict) => {
        if (!verdict?.promise) return;
        // 不再往承诺台账/知识库写一条「AI 承诺」：AI 代发的内容一律不进库
        // （见 11-13 那批「承诺-帮对方查找…」假任务）。跟进本身照旧发送。
        scheduleFollowUp(group, {
          task: verdict.task,
          question: event.content,
          sender: event.sender,
          promisedText: text,
          sourceRef,
        });
      })
      .catch((error) => log('承诺判定异常:', error.message || error));
  } catch (error) {
    log('承诺跟进安排失败:', error.message || error);
  }
}

/** 快速跟进跑完（发了/作罢/限流）后，回写台账状态；纯粹兜账，失败忽略。 */
function markPromiseDone(sourceRef, status) {
  if (!sourceRef) return;
  // 与 ingest 同源：容器网里默认指向 app 服务。127.0.0.1 在 monitor 容器里指向自己，回写必失败。
  const base = new URL(PROMISE_INGEST_URL);
  base.pathname = '/api/promise-keeper';
  fetch(base.toString(), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceRef, status }),
    signal: AbortSignal.timeout(5000),
  }).catch((error) => log('台账状态回写失败:', error.message || error));
}

/** 同一会话同一时间只挂一个跟进；新承诺覆盖旧的（多半是同一件事的更新问法）。 */
function scheduleFollowUp(group, item) {
  const prev = followUps.get(group.id);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => {
    followUps.delete(group.id);
    runFollowUp(group.id, item).catch((error) =>
      log('承诺跟进失败:', error.message || error),
    );
  }, FOLLOWUP_DELAY_MS);
  followUps.set(group.id, { timer });
  log(
    `已承诺跟进（${Math.round(FOLLOWUP_DELAY_MS / 1000)}s 后）${group.name}: ${truncate(item.task, 40)}`,
  );
}

/**
 * 兑现承诺：重新查一次知识库，把结果（或「查不到」）发给对方。
 * 这条不算批次回复，直接发；同样受限流和「对方已不需要就沉默」的约束。
 */
async function runFollowUp(groupId, item) {
  if (shuttingDown) return;
  const cfg = currentConfig;
  if (!cfg?.enabled) return;
  const group = cfg.groups.find((g) => g.id === groupId);
  if (!group || !group.enabled) return;

  const buf = history.get(groupId) || [];
  const historyText =
    buf
      .slice(-12)
      .map((m) => `${m.sender || '某人'}：${String(m.content || '').slice(0, 120)}`)
      .join('\n') || '（无）';

  const combined = `${item.question}\n${item.task}`;
  const asksSchoolwork = /作业|任务|课表|课程|上课|考试|要交|截止|几点/.test(
    combined,
  );
  const knowledgeQuery = [
    item.sender,
    combined,
    asksSchoolwork ? '云谷 作业 任务 待办 课程表' : '',
  ]
    .filter(Boolean)
    .join(' ')
    .trim();
  let knowledge = '';
  if (group.reply?.useKnowledge) {
    const exclude = await getAutoReplyTexts();
    const blocks = [];
    
    blocks.push(await fetchKnowledge(knowledgeQuery, { exclude }));
    knowledge = blocks.filter(Boolean).join('\n');
  }

  const mcpTurn = await buildMcpTurn(cfg);
  const text = await generateFollowUp({
    group,
    modelVariable: cfg.model?.variable,
    question: item.question,
    task: item.task,
    promisedText: item.promisedText,
    knowledge,
    historyText,
    mcp: mcpTurn,
  });

  const base = {
    ts: new Date().toISOString(),
    groupId,
    groupName: group.name,
    sender: item.sender,
    content: String(item.question || '').slice(0, 500),
    task: item.task,
    followUp: true,
    ...(mcpTurn?.used?.length ? { mcpTools: mcpTurn.used } : {}),
  };
  if (!text) {
    await audit({ ...base, status: 'empty-reply', source: 'followup' });
    scheduleSaveState();
    return;
  }
  if (String(text).trim().toUpperCase() === SILENT_SENTINEL) {
    log(`承诺跟进取消（对方已不需要）${group.name}`);
    markPromiseDone(item.sourceRef, 'cancelled');
    await audit({
      ...base,
      status: 'uncertain-skipped',
      reason: 'followup-not-needed',
    });
    scheduleSaveState();
    return;
  }

  const limit = checkLimit(state, group.limits);
  if (!limit.ok) {
    await audit({
      ...base,
      status: 'rate-limited',
      reason: limit.reason,
      usedHour: limit.usedHour,
      usedDay: limit.usedDay,
    });
    scheduleSaveState();
    return;
  }

  const result = await sendMessage(
    groupId,
    text,
    `followup-${Date.now().toString(36)}`,
  );
  if (result.ok) {
    recordSend(state);
    rememberOwnReply(groupId, text);
    markPromiseDone(item.sourceRef, 'fulfilled');
  }
  await audit({
    ...base,
    status: result.ok ? 'sent' : 'send-failed',
    replySource: 'followup',
    replyText: text,
    error: result.error || null,
  });
  scheduleSaveState();
  log(
    result.ok
      ? `承诺跟进已发 ${group.name}: ${truncate(text)}`
      : `承诺跟进发送失败 ${group.name}: ${result.error}`,
  );
}

// ─────────────────────────── 生命周期 ───────────────────────────

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}，退出中…`);
  for (const kind of [...consumers.keys()]) stopConsumer(kind);
  stopBus();
  for (const batch of batches.values()) {
    if (batch.timer) clearTimeout(batch.timer);
  }
  batches.clear();
  for (const followUp of followUps.values()) {
    if (followUp.timer) clearTimeout(followUp.timer);
  }
  followUps.clear();
  if (saveTimer) clearTimeout(saveTimer);
  pruneState(state);
  saveState(statePath(), state).finally(() =>
    saveHistory().catch(() => {}).finally(() => process.exit(0)),
  );
  // 兜底：3s 内没退干净就强退。
  setTimeout(() => process.exit(0), 3000).unref?.();
}

async function main() {
  log(`启动（配置 ${settingsPath() || '未定位'}）`);
  if (!settingsPath()) {
    log('未配置 VAULT_PATH / MONITOR_CONFIG_PATH，无法定位配置，退出');
    process.exit(1);
  }
  state = await loadState(statePath());
  await loadHistory();
  // 把我们发出过的文本装回内存：重启前发的回复，回声可能还在路上。
  for (const [text, at] of Object.entries(state.sentEchoes || {})) {
    const ts = Number(at);
    if (Number.isFinite(ts) && Date.now() - ts < SENT_ECHO_TTL_MS) {
      recentlySent.set(text, ts);
    }
  }
  state.startedAt = Date.now();
  // 重启后沿用上次记下的订阅冷却，避免刚起来就去撞服务端限流（只会让冷却更长）。
  const persistedCooldown = state.health?.cooldownUntil;
  if (persistedCooldown && persistedCooldown > Date.now()) {
    busCooldownUntil = persistedCooldown;
    log(`沿用上次的订阅冷却至 ${new Date(busCooldownUntil).toISOString()}`);
  }
  await reconcile();

  // 不 unref：空闲（禁用）时也保持进程存活，等待配置被打开。
  setInterval(() => {
    reconcile().catch((error) => log('reconcile 失败:', error.message || error));
  }, RECONCILE_MS);
  // 心跳：即使没有消息，也让状态页知道服务还活着。
  setInterval(() => {
    publishRuntime();
    scheduleSaveState();
  }, 30000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  log('未处理的 Promise 异常:', reason);
});

main().catch((error) => {
  log('致命错误:', error);
  process.exit(1);
});
