import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/**
 * 云谷作业「截止前自动标记已交」守护进程。
 *
 * 用户要求：所有待交作业，在截止前 1 分钟仍没交，就自动调平台的
 * `POST /api/users/taskPublish/status`（status=4，学生自己的「标记为已交」），
 * 不生成附件、不写正文。
 *
 * 必须知道的边界（用户已确认）：
 *  - 平台只对 `needEnclosure === false` 的作业显示「标记为已交」按钮；这里
 *    不做这个过滤，一律尝试。服务端是否接受由云谷决定，拒绝会记进日志。
 *  - 这是真实的写操作，老师侧会看到「已交」，没有内容可批。无法撤销。
 *  - 不绕过登录：只读 ~/.yungu/session.json 里现成的 SESSION，过期就停。
 *
 * 数据来源与采集器一致：~/.yungu/session.json + ~/yungu-data/tasks.json。
 * 幂等状态写在 ~/yungu-data/auto-submit-state.json，重启不会重复标记。
 */

const HOME = os.homedir();
const SESSION_PATH =
  process.env.YUNGU_SESSION_PATH || path.join(HOME, '.yungu', 'session.json');
const DATA_DIR = process.env.YUNGU_DATA_DIR || path.join(HOME, 'yungu-data');
const TASKS_PATH = path.join(DATA_DIR, 'tasks.json');
const STATE_PATH = path.join(DATA_DIR, 'auto-submit-state.json');
const LOG_PATH = path.join(DATA_DIR, 'auto-submit.log');

const REQUEST_TIMEOUT_MS = 15_000;
const SESSION_EXPIRED_CODES = new Set([1000, 9001]);
const MAX_LOG_BYTES = 5 * 1024 * 1024;

function intEnv(name, fallback, min) {
  const raw = parseInt(process.env[name] || '', 10);
  if (!Number.isFinite(raw) || raw < min) return fallback;
  return raw;
}

// 只处理快照里 doTaskStatus 为「还欠着交」的作业。
const INCLUDE_REVISE = process.env.YUNGU_AUTOSUBMIT_INCLUDE_REVISE !== '0';
const SKIP_GROUP = process.env.YUNGU_AUTOSUBMIT_SKIP_GROUP === '1';
const LEAD_MS = intEnv('YUNGU_AUTOSUBMIT_LEAD_MS', 60_000, 15_000);
const SCAN_MS = intEnv('YUNGU_AUTOSUBMIT_SCAN_MS', 10_000, 2_000);
// 同一个任务两次调用之间的冷却，避免网络抖动时每秒打一枪。
const RETRY_COOLDOWN_MS = intEnv(
  'YUNGU_AUTOSUBMIT_RETRY_COOLDOWN_MS',
  8_000,
  2_000,
);
// 一分钟窗口内最多试几次；8s 冷却 + 10s 扫描大约 5~6 次。
const MAX_ATTEMPTS = intEnv('YUNGU_AUTOSUBMIT_MAX_ATTEMPTS', 8, 1);

/* ───────────────────────────── 纯函数（可测） ───────────────────────────── */

export function toEpochMs(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  // 'YYYY-MM-DD HH:mm:ss' -> 显式 T，且不加 Z：平台给的是本地时间。
  const parsed = Date.parse(text.replace(' ', 'T'));
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function isOpenTask(task, { includeRevise = true } = {}) {
  const status = task?.doTaskStatus;
  if (status === '未交') return true;
  if (includeRevise && status === '待修改') return true;
  return false;
}

/**
 * 选出「还欠着交、且距截止不超过 leadMs」的任务，按截止时间升序。
 * 截止时间已过（remaining <= 0）不选：平台那边已经算逾期，标记也晚了。
 */
export function selectDueTasks(tasks, now, opts = {}) {
  const leadMs = opts.leadMs ?? LEAD_MS;
  const includeRevise = opts.includeRevise ?? INCLUDE_REVISE;
  const skipGroup = opts.skipGroup ?? SKIP_GROUP;
  const out = [];
  for (const task of tasks || []) {
    if (!isOpenTask(task, { includeRevise })) continue;
    if (skipGroup && Number(task.distributionType) === 2) continue;
    const deadline = toEpochMs(task.deadlineTimeMillis);
    if (!deadline) continue;
    const remaining = deadline - now;
    if (remaining <= 0 || remaining > leadMs) continue;
    out.push(task);
  }
  return out.sort(
    (a, b) => toEpochMs(a.deadlineTimeMillis) - toEpochMs(b.deadlineTimeMillis),
  );
}

/** 平台的标记接口要用内部 taskId，不是 taskPublishId。 */
export function buildMarkPayload(task, session) {
  const isGroup = Number(task?.distributionType) === 2;
  const userId = task?.stuId ?? session?.userId ?? null;
  const teamId = task?.teamId ?? null;
  return {
    status: 4,
    taskId: task?.taskId,
    userIds: isGroup ? null : userId != null ? [userId] : [],
    teamIds: isGroup && teamId != null ? [teamId] : null,
  };
}

/* ───────────────────────────── 运行时 ───────────────────────────── */

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    try {
      if (fs.statSync(LOG_PATH).size > MAX_LOG_BYTES) {
        fs.renameSync(LOG_PATH, `${LOG_PATH}.1`);
      }
    } catch {
      // 日志文件还不存在，直接写。
    }
    fs.appendFileSync(LOG_PATH, `${line}\n`);
  } catch {
    // 日志写不进去不能影响主流程。
  }
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, filePath);
}

function loadState() {
  try {
    const state = readJson(STATE_PATH);
    if (state && typeof state === 'object' && state.tasks) return state;
  } catch {
    // 首次运行或文件损坏：从空状态开始。
  }
  return { version: 1, tasks: {} };
}

function saveState(state) {
  try {
    writeJsonAtomic(STATE_PATH, state);
  } catch (error) {
    log(`保存状态失败：${error.message}`);
  }
}

function readSession() {
  const session = readJson(SESSION_PATH);
  if (!session?.sessionId || !session?.baseUrl) {
    const error = new Error('session.json 缺少 sessionId 或 baseUrl');
    error.reason = 'bad_session';
    throw error;
  }
  return session;
}

async function postStatus(session, payload) {
  const url = new URL('/api/users/taskPublish/status', session.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        cookie: `SESSION=${session.sessionId}; cookie-language=cn`,
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      const error = new Error(`云谷返回非 JSON（HTTP ${res.status}）`);
      error.reason = 'parse_error';
      throw error;
    }
    if (data.ifLogin === false || SESSION_EXPIRED_CODES.has(data.code)) {
      const error = new Error('云谷会话已过期');
      error.reason = 'session_expired';
      throw error;
    }
    return data;
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeout = new Error('云谷请求超时');
      timeout.reason = 'timeout';
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function classifyFailure(message) {
  const text = String(message || '');
  if (/已过期|已截止|过期/.test(text)) return 'expired';
  if (/已提交|已交|已确认|已完成/.test(text)) return 'done';
  return 'failed';
}

async function attemptOne(task, record, session, { dryRun }) {
  const key = String(task.taskPublishId);
  const payload = buildMarkPayload(task, session);
  record.attempts = (record.attempts || 0) + 1;
  record.lastAttemptAt = Date.now();
  record.taskId = task.taskId;
  record.title = task.title;
  record.courseName = task.courseName;

  if (!payload.taskId) {
    record.status = 'failed';
    record.lastError = '缺少内部 taskId';
    log(`跳过「${task.title}」(${key})：快照里没有内部 taskId`);
    return;
  }

  if (dryRun) {
    record.status = 'dry-run';
    record.lastError = null;
    log(
      `[dry-run] 会对「${task.title}」(${key}) 调 status=4，payload=${JSON.stringify(payload)}`,
    );
    return;
  }

  try {
    const data = await postStatus(session, payload);
    // 平台的成功形态是 { status: true, code: 0 }；失败是 status:false 或
    // 非 0 的 code（例如 1039 任务不存在）。两者都当失败，避免把错误响应
    // 记成「已交」。
    const ok =
      data.status !== false && (data.code === 0 || data.code == null);
    if (ok) {
      record.status = 'done';
      record.lastError = null;
      record.doneAt = Date.now();
      log(
        `已标记已交：「${task.title}」(${key} · ${task.courseName} · 截止 ${task.deadline})`,
      );
    } else {
      const message = data.message || data.code || '未知错误';
      record.status = classifyFailure(message);
      record.lastError = String(message);
      log(
        `标记失败：「${task.title}」(${key}) 第 ${record.attempts} 次：${message}`,
      );
    }
  } catch (error) {
    record.status = 'failed';
    record.lastError = error.message;
    if (error.reason === 'session_expired') {
      // 会话过期时重试也没意义：交给外层抑制日志频率。
      const wrapped = new Error(error.message);
      wrapped.reason = 'session_expired';
      throw wrapped;
    }
    log(
      `标记异常：「${task.title}」(${key}) 第 ${record.attempts} 次：${error.message}`,
    );
  }
}

function readTasksSnapshot() {
  const snapshot = readJson(TASKS_PATH);
  if (Array.isArray(snapshot?.tasks)) return snapshot.tasks;
  if (Array.isArray(snapshot?.data)) return snapshot.data;
  return [];
}

async function runCycle({ dryRun }) {
  const state = loadState();
  const now = Date.now();
  let session;
  try {
    session = readSession();
  } catch (error) {
    if (now - (globalThis.__lastSessionLogAt || 0) > 10 * 60 * 1000) {
      globalThis.__lastSessionLogAt = now;
      log(`读不到云谷会话，跳过本轮：${error.message}`);
    }
    return;
  }

  let tasks;
  try {
    tasks = readTasksSnapshot();
  } catch (error) {
    log(`读取任务快照失败，跳过本轮：${error.message}`);
    return;
  }

  const due = selectDueTasks(tasks, now, {
    leadMs: LEAD_MS,
    includeRevise: INCLUDE_REVISE,
    skipGroup: SKIP_GROUP,
  });
  if (due.length === 0) return;

  let stateChanged = false;
  for (const task of due) {
    const key = String(task.taskPublishId);
    const record = state.tasks[key] || { attempts: 0 };
    state.tasks[key] = record;

    if (record.status === 'done' || record.status === 'expired') continue;
    if ((record.attempts || 0) >= MAX_ATTEMPTS) continue;
    if (
      record.lastAttemptAt &&
      now - record.lastAttemptAt < RETRY_COOLDOWN_MS
    ) {
      continue;
    }

    try {
      await attemptOne(task, record, session, { dryRun });
    } catch (error) {
      if (error.reason === 'session_expired') {
        record.lastError = error.message;
        stateChanged = true;
        if (now - (globalThis.__lastSessionLogAt || 0) > 10 * 60 * 1000) {
          globalThis.__lastSessionLogAt = now;
          log('云谷会话已过期，自动标记暂停，请重新登录后再恢复');
        }
        break;
      }
      record.lastError = error.message;
    }
    record.updatedAt = Date.now();
    stateChanged = true;
  }

  if (stateChanged) saveState(state);
}

function printDueList() {
  let tasks;
  try {
    tasks = readTasksSnapshot();
  } catch (error) {
    console.error(`读取任务快照失败：${error.message}`);
    process.exitCode = 1;
    return;
  }
  const now = Date.now();
  const pending = tasks.filter((task) =>
    isOpenTask(task, { includeRevise: INCLUDE_REVISE }),
  );
  console.log(`待交作业 ${pending.length} 条（now=${new Date(now).toISOString()}）`);
  for (const task of pending.sort(
    (a, b) => toEpochMs(a.deadlineTimeMillis) - toEpochMs(b.deadlineTimeMillis),
  )) {
    const deadline = toEpochMs(task.deadlineTimeMillis);
    const mins = deadline ? Math.round((deadline - now) / 60000) : null;
    console.log(
      [
        task.taskPublishId,
        task.doTaskStatus,
        task.deadline,
        mins == null ? '无截止' : `${mins} 分钟后`,
        Number(task.distributionType) === 2 ? '组任务' : '个人',
        task.needEnclosure === false ? '免附件' : '需附件',
        task.title,
      ].join(' | '),
    );
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const once = argv.includes('--once');
  const taskArgIndex = argv.indexOf('--task');
  const forcedTaskId = taskArgIndex >= 0 ? argv[taskArgIndex + 1] : null;

  if (argv.includes('--list')) {
    printDueList();
    return;
  }

  log(
    `start lead=${Math.round(LEAD_MS / 1000)}s scan=${Math.round(SCAN_MS / 1000)}s ` +
      `revise=${INCLUDE_REVISE ? 'on' : 'off'} skipGroup=${SKIP_GROUP ? 'on' : 'off'} ` +
      `dryRun=${dryRun}`,
  );

  if (forcedTaskId) {
    // 手动对单条任务执行一次（默认真的写，除非 --dry-run）。
    const tasks = readTasksSnapshot();
    const task = tasks.find(
      (item) => String(item.taskPublishId) === String(forcedTaskId),
    );
    if (!task) {
      log(`快照里找不到任务 ${forcedTaskId}`);
      process.exitCode = 1;
      return;
    }
    const session = readSession();
    const state = loadState();
    const record = state.tasks[String(task.taskPublishId)] || { attempts: 0 };
    state.tasks[String(task.taskPublishId)] = record;
    await attemptOne(task, record, session, { dryRun });
    record.updatedAt = Date.now();
    saveState(state);
    return;
  }

  if (once) {
    await runCycle({ dryRun });
    return;
  }

  await runCycle({ dryRun });

  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runCycle({ dryRun });
    } catch (error) {
      log(`cycle 异常：${error.stack || error.message}`);
    } finally {
      running = false;
    }
  }, SCAN_MS);
}

// 只有直接运行时才启动；被测试 import 时什么都不做。
const isDirectRun =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((error) => {
    log(`fatal: ${error.stack || error.message}`);
    process.exit(1);
  });
}
