import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addDaysKey,
  localDateKey,
  normaliseScheduleDays,
  snapshotCoversDay,
  toScheduleEntries,
} from './scheduleDays.mjs';
import {
  writeSnapshotGuarded as writeSnapshotGuardedPure,
  mergeCycleStatus,
} from './snapshotGuard.mjs';

const HOME = os.homedir();
const SESSION_PATH = path.join(HOME, '.yungu', 'session.json');
const DATA_DIR = path.join(HOME, 'yungu-data');

// The daemon runs for days, so an edit to this file would otherwise not take
// effect until a manual `launchctl kickstart` — and worse, the stale process
// keeps overwriting snapshots in the old shape. Recording our own mtime at
// startup lets the loop notice the edit and exit so launchd reloads us.
const SELF_PATH = fileURLToPath(import.meta.url);
const SELF_MTIME_AT_START = fs.statSync(SELF_PATH).mtimeMs;

function selfSourceChanged() {
  try {
    return fs.statSync(SELF_PATH).mtimeMs !== SELF_MTIME_AT_START;
  } catch {
    return false;
  }
}
const LOG_PATH = path.join(DATA_DIR, 'collector.log');
// Polling cadence for the task/message cycle. Configurable so a laptop and a
// server can pick different values without editing the script. Defaults to
// 10 min; override with YUNGU_POLL_INTERVAL_MS (milliseconds).
const TASK_INTERVAL_MS = (() => {
  const raw = parseInt(process.env.YUNGU_POLL_INTERVAL_MS || '', 10);
  // Floor at 15s to avoid hammering the upstream if someone typos the value.
  return Number.isFinite(raw) && raw >= 15000 ? raw : 10 * 60 * 1000;
})();
const REQUEST_TIMEOUT_MS = 20000;
// 单轮采集 / 守护超时。
//
// 2026-10-16 14:05Z 起这个进程卡在 ep_poll 整整 20 小时：日志一行不动、
// 快照停在那一刻，进程却还活着（docker 看是 Up）。单请求虽然有 20s 超时，
// 但"某一轮永远不结束"这种卡法没有被任何东西兜住——于是采集静默停摆，
// 谁都以为它还在跑。下面两层兜底：单轮超过 10 分钟直接判死；15 分钟没有任何
// 一轮完成就主动退出，交给 docker 的 restart: unless-stopped 拉起新进程。
const CYCLE_TIMEOUT_MS =
  parseInt(process.env.YUNGU_CYCLE_TIMEOUT_MS || '', 10) || 10 * 60 * 1000;
const STALL_EXIT_MS =
  parseInt(process.env.YUNGU_STALL_EXIT_MS || '', 10) || 15 * 60 * 1000;

/** 给一轮采集加硬性截止时间；超时后原 promise 不再有人等，进程会随后退出。 */
function withTimeout(promise, ms, label) {
  let timer;
  const span = ms < 60000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60000)} 分钟`;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} 超时 ${span}`)),
      ms,
    );
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}
// Page size for the unread-message pull. 200 matches the tasks list and returns
// the whole inbox in one call for any realistic account.
const MESSAGES_PAGE_SIZE = 200;

// Collection windows, local time. Tasks are polled only between 08:00 and
// 22:30; the timetable is pulled once a day at 09:00.
const TASK_WINDOW_START_MIN = 8 * 60;
const TASK_WINDOW_END_MIN = 22 * 60 + 30;
const SCHEDULE_HOUR = 9;

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(LOG_PATH, `${line}\n`);
  } catch {}
  console.log(line);
}

/** 上次记录「会话失效」的时间：避免每分钟重复刷同样的错误。 */
let lastSessionExpiredLogAt = 0;

function readSession() {
  if (!fs.existsSync(SESSION_PATH)) {
    throw new Error(`session file missing: ${SESSION_PATH}`);
  }
  const session = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
  if (!session.sessionId || !session.baseUrl) {
    throw new Error('session file missing sessionId or baseUrl');
  }
  return session;
}

function writeSnapshot(name, value) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const target = path.join(DATA_DIR, name);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function readSnapshot(name) {
  const file = path.join(DATA_DIR, name);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 护栏逻辑抽到 snapshotGuard.mjs（纯逻辑 + snapshotGuard.test.js 回归测试），
// 这里只注入本进程的读写与日志，避免「测试的和运行的不是同一份逻辑」。
function writeSnapshotGuarded(name, value, keys, label) {
  return writeSnapshotGuardedPure({
    name,
    value,
    keys,
    label,
    readSnapshot,
    writeSnapshot,
    log,
  });
}

async function request(
  session,
  pathname,
  { method = 'GET', query, body, headers } = {},
) {
  const url = new URL(pathname, session.baseUrl);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      signal: controller.signal,
      headers: {
        cookie: `SESSION=${session.sessionId}; cookie-language=cn`,
        accept: 'application/json, text/plain, */*',
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status: res.status,
        code: 'parse_error',
        message: text.slice(0, 200),
      };
    }
    const loggedIn = data.ifLogin !== false;
    const ok = res.ok && data.code === 0 && loggedIn;
    return { ok, status: res.status, ...data };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      code: 'network_error',
      message: error.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

function isSessionExpired(result) {
  if (result.ifLogin === false) return true;
  if (result.status === 401) return true;
  return result.code === 1000 || result.code === 9001;
}

// Attachments are not a separate API: the task detail HTML embeds them as
// <a href="https://task.yungu.org/api/preview_file?id=NNN" title="real name">.
// The title attribute carries the original filename (the link text is
// truncated), so parse both. Files are served by a public host and come back
// as PDF regardless of the extension in the title.
// Group 1 = url, 2 = file id, 3 = link text. The trailing ([^<]*) is required
// to capture the anchor text: [^>]*> stops at the end of the opening tag, so
// match[0] alone never contains the visible name.
const ATTACHMENT_RE =
  /<a\b[^>]*href=["'](https?:\/\/task\.yungu\.org\/api\/preview_file\?id=(\d+))[^"']*["'][^>]*>([^<]*)/gi;

function extractAttachments(html) {
  if (!html) return [];
  const found = new Map();
  for (const match of String(html).matchAll(ATTACHMENT_RE)) {
    const id = match[2];
    if (found.has(id)) continue;
    const title = /title=["']([^"']+)["']/i.exec(match[0])?.[1]?.trim();
    const text = match[3]?.trim();
    found.set(id, {
      id,
      name: title || text || `附件-${id}`,
      url: match[1],
    });
  }
  return [...found.values()];
}

/**
 * Native attachments live in the per-task detail payload, not in the task list.
 * `/api/getAllTasks` omits them entirely, so a list-only collector sees zero
 * attachments for any assignment whose teacher used the platform uploader —
 * the description then just says "见附件" with no link to follow.
 *
 * `GET /api/getMixedPublishDetail?taskPublishId=N` returns `content.fileList`,
 * where each entry carries `fileId` and a `url` of
 * `/api/preview_file?id=<fileId>` (public, no session cookie). `type: 'link'`
 * entries are not files: their `url` holds a raw HTML snippet such as a
 * bilibili iframe, so the src is unwrapped and kept as an outbound link.
 */
function fileListToAttachments(fileList) {
  if (!Array.isArray(fileList)) return [];
  const found = new Map();
  for (const file of fileList) {
    const name = String(file?.fileName ?? '').trim();
    if (!name) continue;
    const rawUrl = String(file?.url ?? '').trim();
    if (file?.type === 'link' || /^(link|url)$/i.test(String(file?.type))) {
      const src =
        /src=["']([^"']+)["']/i.exec(rawUrl)?.[1] ??
        (/^https?:\/\//i.test(rawUrl) ? rawUrl : '');
      if (src)
        found.set(`link:${src}`, { id: null, name, url: src, type: 'link' });
      continue;
    }
    const id = String(file?.fileId ?? '').trim();
    if (!/^\d+$/.test(id)) continue;
    found.set(id, {
      id,
      name,
      url: `https://task.yungu.org/api/preview_file?id=${id}`,
      type: file?.type ?? null,
      size: file?.fileSize ?? null,
    });
  }
  return [...found.values()];
}

/**
 * Same file, two records: a teacher who attaches a file through the uploader
 * *and* links it in the description gets two distinct fileIds for one document
 * (e.g. 10943144 in the description vs 10943129 in fileList). Ids therefore
 * cannot be the only key — compare normalised names too, and let fileList win
 * because it carries type and size.
 */
function attachmentNameKey(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[：]/g, ':')
    .replace(/[（）]/g, (c) => (c === '（' ? '(' : ')'))
    .replace(/[　\s]+/g, ' ')
    .replace(/[.,;'"`]+$/g, '');
}

function mergeAttachments(fromDescription, fromFileList) {
  const byId = new Map();
  const byName = new Map();
  const add = (item) => {
    const key = attachmentNameKey(item.name);
    const clash = byName.get(key);
    if (clash) byId.delete(clash.id);
    byId.set(item.id || `url:${item.url}`, item);
    byName.set(key, item);
  };
  for (const item of fromDescription) add(item);
  for (const item of fromFileList) add(item);
  return [...byId.values()];
}

// Grading states that are safe to age out. Anything else (未交 / 待修改) is never
// touched, so an unfinished assignment never disappears from the list.
const SETTLED_STATES = new Set(['已交', '已确认']);
// Days counted from the last submission. Past that the whole record goes: the
// requirement HTML is ~70 KB of editor markup and the attachment list adds more,
// so keeping settled work around costs snapshot size for content nobody reopens.
const SETTLED_RETENTION_DAYS = 40;
// Ceiling on tasks carried in a single snapshot. Unsettled tasks are never
// pruned by age, so on an account that keeps years of open assignments the
// snapshot — and the per-task detail request loop — grew without bound.
const MAX_TASKS = Math.max(
  50,
  parseInt(process.env.YUNGU_MAX_TASKS || '300', 10),
);

/**
 * Yungu is inconsistent about timestamps: publishTimeMillis/deadlineTimeMillis
 * are epoch milliseconds, but modifiedTime is a local-time string such as
 * '2026-09-05 08:56:02'. Comparing that string to a numeric cutoff yields NaN,
 * so the comparison is always false and nothing is ever pruned. Normalise to
 * epoch ms first; anything unparseable returns 0 so the caller keeps the task.
 */
function toEpochMs(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  // 'YYYY-MM-DD HH:mm:ss' is not parseable on every engine, and Safari needs
  // the explicit T form. No trailing Z: the value is already local time.
  const normalised = text.replace(' ', 'T');
  const parsed = Date.parse(normalised);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Drop settled assignments once their last submission is older than the
 * retention window. The whole record goes, not just the payload: settled work is
 * exactly the part nobody reopens, and the requirement HTML alone is ~70 KB of
 * nested editor markup per assignment.
 *
 * The clock starts at the last submission, not at the deadline. A long-open
 * assignment published in March and handed in yesterday must survive — counting
 * from the deadline would delete it the morning after it was submitted.
 * `modifiedTime` is the submission moment (Yungu bumps it when the student
 * submits); the publish/deadline stamps are only fallbacks for the rare record
 * that has no modifiedTime at all.
 */
function pruneSettledTasks(tasks, now = Date.now()) {
  const cutoff = now - SETTLED_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const kept = [];
  let dropped = 0;
  for (const task of tasks) {
    const settled = SETTLED_STATES.has(task.doTaskStatus);
    const stamp =
      toEpochMs(task.modifiedTime) ||
      toEpochMs(task.publishTimeMillis) ||
      toEpochMs(task.deadlineTimeMillis);
    if (settled && stamp > 0 && stamp < cutoff) {
      dropped += 1;
      continue;
    }
    kept.push(task);
  }
  return { kept, dropped };
}

/**
 * Keep at most MAX_TASKS tasks, prioritising the ones the user can act on.
 * Unsettled tasks first, then most-recently-touched, so the cap degrades to
 * "older history is not synced" rather than "pending work disappears".
 */
function capTasks(tasks, max = MAX_TASKS) {
  if (tasks.length <= max) return tasks;
  const rank = (task) => {
    const settled = SETTLED_STATES.has(task.doTaskStatus);
    const stamp =
      toEpochMs(task.modifiedTime) ||
      toEpochMs(task.publishTimeMillis) ||
      toEpochMs(task.deadlineTimeMillis);
    return { settled, stamp };
  };
  return [...tasks]
    .map((task, index) => ({ task, index, ...rank(task) }))
    .sort((a, b) => {
      if (a.settled !== b.settled) return a.settled ? 1 : -1;
      if (a.stamp !== b.stamp) return b.stamp - a.stamp;
      return a.index - b.index;
    })
    .slice(0, max)
    .map((entry) => entry.task);
}

/**
 * One detail request per task, run with bounded concurrency. Failures are
 * non-fatal: a task keeps whatever the description yielded, so a flaky detail
 * call degrades to the old behaviour instead of blanking the page.
 */
async function attachFileLists(session, tasks) {
  const seeded = tasks.map((task) => ({
    ...task,
    attachments: extractAttachments(task.taskDescription),
  }));
  const results = new Array(seeded.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < seeded.length) {
      const index = cursor++;
      const task = seeded[index];
      const id = task.taskPublishId;
      if (id == null || id === '') {
        results[index] = task;
        continue;
      }
      try {
        const detail = await request(session, '/api/getMixedPublishDetail', {
          query: { taskPublishId: id },
        });
        const payload = detail?.ok ? detail.content : null;
        if (payload && typeof payload === 'object') {
          results[index] = {
            ...task,
            needEnclosure: payload.needEnclosure ?? task.needEnclosure,
            attachments: mergeAttachments(
              task.attachments,
              fileListToAttachments(payload.fileList),
            ),
          };
          continue;
        }
      } catch {
        // Fall through to the description-only result.
      }
      results[index] = task;
    }
  };
  const width = Math.min(6, seeded.length);
  await Promise.all(Array.from({ length: width }, worker));
  return results;
}

// PageSize for the task list. Careful: /api/getAllTasks paginates by *task*,
// not by group — once the account holds more than one page of tasks the newest
// ones (the list is ordered oldest→newest) land on page 2+, and a page-1-only
// collector silently misses exactly the fresh homework it exists to collect.
// Verified 2026-11-26: total=205, page 1 returned 200 tasks in a single group,
// page 2 returned the 5 newest — 3 of them 未交.
const TASKS_PAGE_SIZE = 200;
// Hard ceiling on pages per cycle so a bogus `total` can never spin forever.
const TASKS_MAX_PAGES = 10;

/**
 * Fetch every page of the task list. Mirrors the paged pull in collectMessages:
 * keep fetching while `total` says more rows exist, tolerating a failed page by
 * using the partial list (the writeSnapshotGuarded below still protects the
 * snapshot from being blanked).
 */
async function fetchAllTasks(session) {
  const query = {
    pageSize: TASKS_PAGE_SIZE,
    inCludeTaskStatus: 3,
    groupId: '',
  };
  let list = await request(session, '/api/getAllTasks', {
    query: { ...query, pageNum: 1 },
  });
  if (!list.ok) return list;

  const total = Number(list.content?.total ?? 0);
  const groups = [
    ...(Array.isArray(list.content?.data) ? list.content.data : []),
  ];
  const pages = Math.min(
    TASKS_MAX_PAGES,
    total > 0 ? Math.ceil(total / TASKS_PAGE_SIZE) : 1,
  );
  for (let pageNum = 2; pageNum <= pages; pageNum += 1) {
    const next = await request(session, '/api/getAllTasks', {
      query: { ...query, pageNum },
    });
    if (!next.ok) {
      log(
        `getAllTasks page ${pageNum} failed code=${next.code} ` +
          `(continuing with ${groups.length} groups from earlier pages)`,
      );
      break;
    }
    const nextData = next.content?.data;
    if (!Array.isArray(nextData) || nextData.length === 0) break;
    groups.push(...nextData);
  }

  return { ...list, content: { ...(list.content ?? {}), data: groups } };
}

async function collectTasks(session) {
  const [list, counts] = await Promise.all([
    fetchAllTasks(session),
    request(session, '/api/taskPublish/getTaskCountForStudent'),
  ]);

  const groups = Array.isArray(list.content?.data) ? list.content.data : [];
  const raw = groups.flatMap((group) =>
    Array.isArray(group?.taskList) ? group.taskList : [],
  );

  // Prune before spending detail requests: settled-and-expired tasks are about to
  // be dropped, so fetching their attachments would be wasted work.
  const { kept, dropped } = pruneSettledTasks(raw.map((task) => ({ ...task })));
  // Hard ceiling on how many tasks get a detail request. `fetchAllTasks` now
  // walks every page, so the flattened array finally holds the *complete* list;
  // attachFileLists below still spends one outbound request per task, so an
  // account that keeps a lot of unsettled work made this loop both slow and
  // unbounded. Actionable tasks are kept first so the cap can never hide work
  // the user still has to do.
  const capped = capTasks(kept);
  const tasks = await attachFileLists(session, capped);

  writeSnapshotGuarded(
    'tasks.json',
    {
      source: '/api/getAllTasks + /api/getMixedPublishDetail',
      fetchedAt: new Date().toISOString(),
      ok: list.ok,
      code: list.code,
      message: list.message,
      // remoteTotal is what Yungu still holds; total is what we actually keep
      // after pruning and capping, so the UI never claims to show more than it has.
      remoteTotal: list.content?.total ?? raw.length,
      total: tasks.length,
      pruned: dropped,
      cappedFrom: capped.length < kept.length ? kept.length : null,
      maxTasks: MAX_TASKS,
      retentionDays: SETTLED_RETENTION_DAYS,
      counts: counts.content ?? null,
      tasks,
    },
    ['tasks'],
    'tasks',
  );

  return {
    ok: list.ok,
    code: list.code,
    tasks,
    dropped,
    attachmentCount: tasks.reduce(
      (n, t) => n + (t.attachments?.length ?? 0),
      0,
    ),
    counts: counts.content,
  };
}

/**
 * Station messages (站内信). We only collect *unread* ones — the product rule is
 * "已读后彻底抹除", and the platform has no delete endpoint, so the read call
 * (`POST /api/messageCenter/read`) is what makes a message leave this feed for
 * good. Holding read history would only recreate the clutter the rule removes.
 *
 * Mirrors `parseAttribute`/`normalizeMessage` in lib/yungu/messages.js. It is
 * duplicated because this file is `.mjs` and the app modules are ESM `.js` that
 * plain Node does not load; keep the two in sync.
 */
function parseMessageAttribute(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeMessage(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const numericId = Number(raw.messageId);
  const messageId = Number.isFinite(numericId) ? numericId : null;
  const attribute = parseMessageAttribute(raw.attribute);
  const taskPublishId = attribute?.taskPublishId;
  const rawRead = raw.ifRead ?? raw.read;
  const read =
    rawRead === true ||
    rawRead === 1 ||
    rawRead === '1' ||
    rawRead === 'true' ||
    rawRead === 'yes';
  return {
    id:
      raw.messageId != null
        ? String(raw.messageId)
        : raw.id != null
          ? String(raw.id)
          : `message-${index}`,
    messageId,
    messageType: Number(raw.messageType) || null,
    title: String(raw.title ?? '').trim(),
    content: String(raw.content ?? '').trim(),
    senderName: String(raw.senderName ?? '').trim() || null,
    senderAvatar: raw.senderAvatar ?? null,
    sendTime: String(raw.messageSendTime ?? '').trim() || null,
    messageUrl: String(raw.messageUrl ?? '').trim() || null,
    ifRead: read ?? false,
    taskPublishId:
      taskPublishId != null && taskPublishId !== ''
        ? String(taskPublishId)
        : null,
    attribute,
  };
}

/**
 * Pull every unread message. `read=false` is required by the endpoint's Spring
 * binder and must be a real boolean; a missing or empty `read` answers
 * `code:9002`. Writes are gated on *success*, not on row count: unlike tasks,
 * an empty result here is the correct steady state after the user reads
 * everything, so the "keep last non-empty snapshot" guard used for tasks would
 * resurrect deleted messages forever.
 */
async function collectMessages(session) {
  const first = await request(session, '/api/messageCenter/page', {
    query: { read: false, pageNo: 1, pageSize: MESSAGES_PAGE_SIZE },
    headers: { domain: 'task' },
  });

  if (!first.ok) {
    log(`messages ok=false code=${first.code} (keeping previous snapshot)`);
    return { ok: false, code: first.code, total: 0, unreadTotal: 0 };
  }

  const content = first.content ?? {};
  const unreadTotal = Number(content.total ?? content.totalCount ?? 0) || 0;
  let raw = Array.isArray(content.data) ? content.data.slice() : [];

  const pages = Math.ceil(unreadTotal / MESSAGES_PAGE_SIZE);
  for (let pageNo = 2; pageNo <= pages; pageNo += 1) {
    const next = await request(session, '/api/messageCenter/page', {
      query: { read: false, pageNo, pageSize: MESSAGES_PAGE_SIZE },
      headers: { domain: 'task' },
    });
    if (!next.ok) break;
    const rows = next.content?.data;
    if (!Array.isArray(rows) || rows.length === 0) break;
    raw = raw.concat(rows);
  }

  const messages = raw.map(normalizeMessage).filter(Boolean);

  writeSnapshot('messages.json', {
    source: '/api/messageCenter/page (read=false)',
    fetchedAt: new Date().toISOString(),
    ok: true,
    code: first.code ?? 0,
    unreadTotal,
    total: messages.length,
    messages,
  });

  return { ok: true, code: first.code, total: messages.length, unreadTotal };
}

function weekRange(now = new Date(), weekOffset = 0) {
  const offset = (now.getDay() + 6) % 7 - weekOffset * 7;
  const monday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - offset,
  );
  const sunday = new Date(
    monday.getFullYear(),
    monday.getMonth(),
    monday.getDate() + 6,
    23,
    59,
    59,
    999,
  );
  return { start: monday.getTime(), end: sunday.getTime() };
}

async function fetchScheduleWeek(
  session,
  preferred,
  { start, end, keepPast },
) {
  const result = await request(
    session,
    '/calendar/api/personal/schdedule/templateForPc',
    {
      query: {
        calendarId: preferred.id,
        weekNumber: 1,
        queryStartTime: start,
        queryEndTime: end,
      },
    },
  );

  const raw = Array.isArray(result.content) ? result.content : [];
  // 已过完的天在这里就丢掉，快照只留「今天起」的部分 —— 顺序即日期升序，
  // 所以今天永远在第一位。前端还会再滤一次，兜住快照跨天没刷新那半天。
  const { days: kept, dropped } = normaliseScheduleDays(raw, {
    weekStart: start,
    today: localDateKey(new Date()),
    keepPast,
  });
  const days = kept.map(({ index, dayName, date, entries }) => ({
    dayIndex: index,
    dayName,
    date,
    entries: toScheduleEntries(entries),
  }));

  const total = days.reduce((sum, day) => sum + day.entries.length, 0);
  const courses = days.reduce(
    (sum, day) => sum + day.entries.filter((e) => e.isCourse).length,
    0,
  );

  return {
    ok: result.ok,
    code: result.code,
    message: result.message,
    days,
    dropped,
    total,
    courses,
  };
}

async function collectSchedule(session) {
  const currentRange = weekRange();
  const nextRange = weekRange(new Date(), 1);
  const calendars = await request(session, '/calendar/api/getAllCalendar', {
    query: { semesterId: session.semesterId, schoolId: session.schoolId },
  });
  const list = Array.isArray(calendars.content) ? calendars.content : [];
  log(`[schedule] calendars=${list.length} first=${list[0]?.name} default=${list.find((c) => c.ifDefaultDisplay)?.name} names=${list.map((c) => `${c.name}#${c.id}`).join('|')}`);
  // 按学部选日历：行事历按「幼儿园/小学/中学」分，学校默认日历常年是小学的，
  // 拿默认日历会让初高中学生看到空课表。stage: 1=幼儿园 2=小学 3=初中 4=高中。
  const stageMatcher = {
    1: /幼儿园/,
    2: /小学/,
    3: /中学|初中/,
    4: /中学|高中/,
  }[Number(session.stage)];
  const preferred =
    (stageMatcher && list.find((c) => stageMatcher.test(c.name))) ||
    list.find((c) => c.ifDefaultDisplay) ||
    list[0] || { id: 91 };

  const todayKey = localDateKey(new Date());
  const current = await fetchScheduleWeek(session, preferred, {
    ...currentRange,
    keepPast: false,
  });

  writeSnapshotGuarded(
    'schedule.json',
    {
      source: '/calendar/api/personal/schdedule/templateForPc',
      fetchedAt: new Date().toISOString(),
      ok: current.ok,
      code: current.code,
      message: current.message,
      calendarId: preferred.id,
      calendarName: preferred.name ?? null,
      weekStart: localDateKey(currentRange.start),
      weekEnd: localDateKey(currentRange.end),
      // 供排障用：本次裁掉了多少天已过去的天。
      prunedPast: current.dropped,
      total: current.total,
      courses: current.courses,
      days: current.days,
    },
    ['days'],
    'schedule',
  );

  // 下一周单独存一份：录制任务只排下一周，且整周都在未来，所以不裁天。
  // 失败时不覆盖上一份好快照（writeSnapshotGuarded）。
  const next = await fetchScheduleWeek(session, preferred, {
    ...nextRange,
    keepPast: true,
  });
  writeSnapshotGuarded(
    'schedule-next.json',
    {
      source: '/calendar/api/personal/schdedule/templateForPc',
      fetchedAt: new Date().toISOString(),
      ok: next.ok,
      code: next.code,
      message: next.message,
      calendarId: preferred.id,
      calendarName: preferred.name ?? null,
      weekOffset: 1,
      weekStart: localDateKey(nextRange.start),
      weekEnd: localDateKey(nextRange.end),
      prunedPast: next.dropped,
      total: next.total,
      courses: next.courses,
      days: next.days,
    },
    ['days'],
    'schedule-next',
  );

  // 这轮到底有没有把「今天这份」刷到，以磁盘上的快照为准，而不是以
  // 「发过请求」为准：空返回会被护栏拦下、保留上一份，此时 fetchedAt 是新的、
  // 日期桶却还停在上周。只有日期对得上才算同步成功，否则 tick 会重试。
  const coversToday = snapshotCoversDay(readSnapshot('schedule.json'), todayKey);
  const nextSnapshot = readSnapshot('schedule-next.json');
  const nextCoversRequestedWeek =
    nextSnapshot?.weekStart === localDateKey(nextRange.start);

  return {
    ok: current.ok,
    code: current.code,
    days: current.days,
    total: current.total,
    courses: current.courses,
    coversToday,
    next: {
      ok: next.ok,
      total: next.total,
      courses: next.courses,
      weekStart: nextSnapshot?.weekStart ?? localDateKey(nextRange.start),
      coversRequestedWeek: nextCoversRequestedWeek,
    },
  };
}

async function collectProfile(session) {
  const [user, semester, subjects] = await Promise.all([
    request(session, '/api/currentUser'),
    request(session, '/api/homeSchool/currentSemesterId'),
    request(session, '/api/list/all/subject'),
  ]);

  writeSnapshot('profile.json', {
    fetchedAt: new Date().toISOString(),
    user: {
      ok: user.ok,
      loginId: session.loginId,
      userId: session.userId,
      studentNo: session.studentNo,
      name: user.content?.name ?? null,
      schoolId: session.schoolId,
      grade: session.grade,
      stage: session.stage,
      currentIdentity: user.content?.currentIdentity ?? null,
    },
    currentSemesterId: semester.content ?? null,
    subjects: subjects.content ?? null,
  });

  return { user, semester, subjects };
}

/**
 * Wall-clock helpers for the collection windows.
 *
 * The daemon used to decide when to run from a tick counter (`tick % 144`),
 * which drifts: `setInterval` does not fire while the Mac is asleep, so the
 * counter never advances and a "daily" sync ends up anchored to whenever the
 * process happened to start. Everything below is derived from the actual clock
 * instead, so the windows hold across sleep and across restarts.
 */
function localDayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function minutesOfDay(ms) {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
}

function inTaskWindow(ms) {
  const m = minutesOfDay(ms);
  return m >= TASK_WINDOW_START_MIN && m <= TASK_WINDOW_END_MIN;
}

function atMinutes(ms, minutes) {
  const d = new Date(ms);
  d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return d.getTime();
}

/** True once it is 09:00 and today's timetable sync has not happened yet. */
function scheduleDue(now, lastScheduleSync) {
  if (minutesOfDay(now) < SCHEDULE_HOUR * 60) return false;
  if (!lastScheduleSync) return true;
  const stamp = Date.parse(lastScheduleSync);
  if (Number.isNaN(stamp)) return true;
  return localDayKey(stamp) < localDayKey(now);
}

/**
 * Diagnostics only: did the sleep span actually cover an in-window slot?
 *
 * This does *not* gate collection. Every run is a full snapshot, so a skipped
 * slot costs nothing — the next run inside the window re-fetches everything.
 * It is reported in the log so a long sleep is visible rather than silent.
 */
function missedTaskSlot(now, lastTaskRunAt) {
  const from = Math.max(
    lastTaskRunAt || 0,
    atMinutes(now, TASK_WINDOW_START_MIN),
  );
  const to = Math.min(now, atMinutes(now, TASK_WINDOW_END_MIN));
  return to > from;
}

async function runCycle({ withTasks, withSchedule }) {
  let session;
  try {
    session = readSession();
  } catch (error) {
    log(`FATAL ${error.message}`);
    return { scheduleSynced: false };
  }

  // 每轮开头先记一行：卡死的时候，日志至少能指出卡在哪一步。
  // （之前 10-16 那次静默卡死，最后一行是上一个周期的 messages，看不出新周期是否启动。）
  log(`cycle start tasks=${withTasks} schedule=${withSchedule}`);
  const profile = await collectProfile(session);
  log(
    `profile ok=${profile.ok !== false} ` +
      `session=${isSessionExpired(profile.user) ? 'expired' : 'valid'}`,
  );
  if (isSessionExpired(profile.user)) {
    // 会话失效后每轮都会走到这里；一分钟一条会把 collector.log 刷爆，
    // 但完全不吭声又会让"采集停了"没人发现。折中：上线首轮记一次，之后每小时一次。
    const nowMs = Date.now();
    if (nowMs - lastSessionExpiredLogAt > 60 * 60 * 1000) {
      lastSessionExpiredLogAt = nowMs;
      log(
        'SESSION EXPIRED: refresh ~/.yungu/session.json (browser cookie) to resume collection',
      );
    }
    writeSnapshot('status.json', {
      // 保留上一轮的 taskCount/pendingCount：会话失效时快照不再更新，
      // 但 yungu_get_status 仍要能报出「最后一次采到了多少条」。
      ...(readSnapshot('status.json') || {}),
      fetchedAt: new Date().toISOString(),
      sessionValid: false,
      ok: false,
      reason: profile.user.message || 'ifLogin=false',
    });
    return { scheduleSynced: false };
  }
  // 会话恢复正常了，下次失效要重新报一次。
  lastSessionExpiredLogAt = 0;

  const now = Date.now();
  const previous = readSnapshot('status.json') || {};
  const stamp = new Date(now).toISOString();
  const status = {
    ...previous,
    fetchedAt: stamp,
    sessionValid: true,
    semesterId: session.semesterId,
  };
  // 会话恢复后要把上次失效时写的 reason 抹掉：status 是 ...previous 增量合并，
  // 不清掉的话「请刷新！」会永久留在状态文件里，骗到所有读它的人（含 MCP 工具）。
  delete status.reason;

  if (withTasks) {
    const tasks = await collectTasks(session);
    const pending = tasks.tasks.filter((t) =>
      ['未交', '待修改'].includes(t.doTaskStatus),
    ).length;
    log(
      `tasks ok=${tasks.ok} code=${tasks.code} kept=${tasks.tasks.length} ` +
        `pruned=${tasks.dropped} attachments=${tasks.attachmentCount} pending=${pending}`,
    );
    status.tasksOk = tasks.ok;
    status.lastTaskRunAt = stamp;
    // MCP 的 yungu_get_status 和页面自检都读这几个字段。以前只有采集器日志里
    // 打了 pending，状态文件里没有，工具侧就只能报 0。
    status.ok = Boolean(tasks.ok);
    status.taskCount = tasks.tasks.length;
    status.pendingCount = pending;
    status.tasksFetchedAt = stamp;

    // Same 08:00–22:30 window as tasks. Runs after the task snapshot so a
    // message failure can never cost us the task data.
    const messages = await collectMessages(session);
    log(
      `messages ok=${messages.ok} code=${messages.code} ` +
        `unread=${messages.total} remoteUnread=${messages.unreadTotal}`,
    );
    status.messagesOk = messages.ok;
    status.lastMessageRunAt = stamp;
    status.unreadMessages = messages.total;
  }

  let scheduleSynced = false;
  if (withSchedule) {
    const schedule = await collectSchedule(session);
    // 周日上午 10 点的录制任务同步只认 schedule-next；那份还停在本周时，
    // 当天的上传会被「快照周次不是下一周」挡掉，所以周日把「下一周刷到了没」
    // 也算进成功条件，没刷到就继续重试。
    const needsNextWeek = new Date(now).getDay() === 0;
    scheduleSynced =
      schedule.coversToday &&
      (!needsNextWeek || schedule.next?.coversRequestedWeek === true);
    log(
      `schedule ok=${schedule.ok} code=${schedule.code} entries=${schedule.total} courses=${schedule.courses} ` +
        `coversToday=${schedule.coversToday} nextWeek=${schedule.next?.weekStart ?? '?'} ` +
        `nextEntries=${schedule.next?.total ?? 0} nextCourses=${schedule.next?.courses ?? 0} ` +
        `nextCovers=${Boolean(schedule.next?.coversRequestedWeek)} synced=${scheduleSynced}`,
    );
    status.nextScheduleWeekStart = schedule.next?.weekStart ?? null;
    if (scheduleSynced) {
      status.lastScheduleSync = stamp;
      status.scheduleFetchedAt = stamp;
      status.nextScheduleFetchedAt = stamp;
    } else {
      // 只有真正刷到今天的课表才标记「今天已同步」；否则下一轮（10 分钟）
      // 会继续重试，直到平台把新一周放出来。这里不写 lastScheduleSync，
      // 状态里保留的仍是上一次成功的时间。
      log('schedule not covering today yet — will retry on the next cycle');
    }
  }

  // 收尾必须与磁盘当前 status 再合并：status 是本轮开始时的副本，而护栏会在
  // 本轮中途改写 stale/lastGoodAt/lastEmptyAt。直接覆盖会把刚清掉的 stale 写回来。
  writeSnapshot('status.json', mergeCycleStatus(readSnapshot('status.json'), status));
  return { scheduleSynced };
}

async function main() {
  const once = process.argv.includes('--once');
  const scheduleOnly = process.argv.includes('--schedule-only');
  log(`collector start mode=${once ? 'once' : 'daemon'}${scheduleOnly ? ' scheduleOnly' : ''}`);

  if (once) {
    await runCycle({ withTasks: !scheduleOnly, withSchedule: true });
    log('collector done');
    return;
  }

  const state = readSnapshot('status.json') || {};
  let lastScheduleSync = state.lastScheduleSync || null;
  // status.lastTaskRunAt is written as an ISO string (see runCycle), so it must
  // be parsed, not Number()'d — Number('2026-09-27T09:05:00.000Z') is NaN, and
  // the `|| 0` fallback silently made every restart look like it had missed
  // every in-window task slot, permanently. Accept either form so a snapshot
  // written by an older build still works.
  let lastTaskRunAt = toEpochMs(state.lastTaskRunAt) || 0;

  // Both decisions come from the wall clock, so they hold across sleep and
  // across launchd restarts. Nothing to catch up manually: setInterval fires
  // as soon as the process resumes, which lands inside the same tick loop.
  const tick = async (gapMs) => {
    const now = Date.now();
    const withTasks = inTaskWindow(now);
    const withSchedule = scheduleDue(now, lastScheduleSync);
    if (gapMs > TASK_INTERVAL_MS * 2) {
      log(
        `woke after a ${Math.round(gapMs / 60000)} min gap ` +
          `(missed in-window slots: ${missedTaskSlot(now, lastTaskRunAt)}), ` +
          `tasks=${withTasks} schedule=${withSchedule}`,
      );
    }
    if (!withTasks && !withSchedule) return;
    try {
      const result = await withTimeout(
        runCycle({ withTasks, withSchedule }),
        CYCLE_TIMEOUT_MS,
        'runCycle',
      );
      // 只有这一轮真的把今天的课表写进快照，才记为「今天已同步」。
      // 否则保持旧的 lastScheduleSync，scheduleDue 会在下一轮（10 分钟）再试。
      if (withSchedule && result?.scheduleSynced) {
        lastScheduleSync = new Date().toISOString();
      }
      if (withTasks) lastTaskRunAt = Date.now();
    } catch (error) {
      log(`cycle failed: ${error.message}`);
    }
  };

  let lastTickAt = Date.now();
  let running = false;
  let cycleStartedAt = 0;

  // 心跳看门狗：只有「某一轮正在跑」时才计时。窗口外本来就没有轮次，
  // 不能把夜里的安静当成卡死（否则会每 15 分钟重启一次容器）。
  const watchdogEvery = Math.min(
    60 * 1000,
    Math.max(5 * 1000, Math.floor(STALL_EXIT_MS / 3)),
  );
  setInterval(() => {
    if (!running) return;
    const idle = Date.now() - cycleStartedAt;
    if (idle > STALL_EXIT_MS) {
      const span =
        idle < 60000
          ? `${Math.round(idle / 1000)} 秒`
          : `${Math.round(idle / 60000)} 分钟`;
      log(
        `WATCHDOG 这一轮采集已经 ${span} 没有结束 ` +
          `（疑似 fetch/连接池卡死），退出以便 docker 重启`,
      );
      process.exit(1);
    }
  }, watchdogEvery);

  running = true;
  cycleStartedAt = Date.now();
  await tick(0);
  running = false;

  setInterval(() => {
    if (running) return;
    if (selfSourceChanged()) {
      log(
        'source file changed since start — exiting so launchd restarts with new code',
      );
      process.exit(0);
    }
    const now = Date.now();
    const gap = now - lastTickAt;
    lastTickAt = now;
    running = true;
    cycleStartedAt = now;
    tick(gap).finally(() => {
      lastTickAt = Date.now();
      running = false;
    });
  }, TASK_INTERVAL_MS);
}

main().catch((error) => {
  log(`fatal: ${error.stack || error.message}`);
  process.exit(1);
});

// 未捕获的异常/未处理的 rejection 以前会安静地把进程留在半死状态。
// 记一笔再退出，让 docker 重启成一个干净的进程。
process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
  log(`unhandledRejection: ${message}`);
  process.exit(1);
});
process.on('uncaughtException', (error) => {
  log(`uncaughtException: ${error.stack || error.message}`);
  process.exit(1);
});
