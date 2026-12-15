/**
 * 每周日把采集器拉到的「下周课表」原样同步到 recording-share。
 *
 * 数据源：yungu-data/schedule-next.json（collector 每天 9 点更新，整周不裁天）。
 * 触发：周日 10:00 之后；如果容器那时没起来，启动后会在周日继续补跑。
 * 幂等：同一个 weekStart 只成功上传一次，失败会每 10 分钟重试。
 *
 * 「原样」= 只剔除平台一定会 422 的零时长时段，其余 isCourse 条目全部交给
 * 平台自己按「体育/留白/辅导/班会/EL/HS」规则过滤。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordingShareConfig, rsFetch } from '@/lib/recordingShare';

const DATA_DIR =
  process.env.YUNGU_DATA_DIR || path.join(os.homedir(), 'yungu-data');
const NEXT_SNAPSHOT = 'schedule-next.json';
const STATE_SNAPSHOT = 'recording-share-schedule.json';
const SYNC_HOUR = 10;
const RETRY_MS = 10 * 60 * 1000;

function readSnapshot(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf8'));
  } catch {
    return null;
  }
}

function writeSnapshot(name, value) {
  const target = path.join(DATA_DIR, name);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, {
      mode: 0o600,
    });
    fs.renameSync(tmp, target);
  } catch (error) {
    console.error('[recording-share-schedule] write snapshot failed', error);
  }
}

export function localDateKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

/** 下一个周一（周日调用时返回明天）。 */
export function nextMondayKey(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekday = (d.getDay() + 6) % 7; // 周一 0 … 周日 6
  d.setDate(d.getDate() + (7 - weekday));
  return localDateKey(d);
}

export function termForWeek(weekStart) {
  const [year, month] = String(weekStart || '')
    .split('-')
    .map((part) => Number(part));
  if (!year || !month) return '';
  if (month === 1) return `${year - 1}-fall`;
  if (month >= 8) return `${year}-fall`;
  return `${year}-spring`;
}

function weekdayOf(dateKey) {
  const [y, m, d] = String(dateKey || '')
    .split('-')
    .map((part) => Number(part));
  if (!y || !m || !d) return null;
  return (new Date(y, m - 1, d).getDay() + 6) % 7; // 周一 0 … 周日 6
}

/**
 * 把采集器的 schedule-next 快照转成 PUT /me/schedule 的载荷。
 * 同名课程跨天合并成同一门课，时段去重；零时长/缺时间直接丢弃。
 */
export function buildSchedulePayload(snapshot) {
  const week = snapshot?.weekStart;
  const courses = new Map();

  for (const day of Array.isArray(snapshot?.days) ? snapshot.days : []) {
    const weekday = weekdayOf(day?.date);
    if (weekday == null) continue;
    for (const entry of Array.isArray(day?.entries) ? day.entries : []) {
      const name = String(entry?.name || '').trim();
      if (!entry?.isCourse || !name) continue;
      if (!entry.start || !entry.end || entry.end <= entry.start) continue;

      if (!courses.has(name)) {
        courses.set(name, {
          name,
          isCourse: true,
          preferred: true,
          slots: [],
        });
      }
      const slot = {
        weekday,
        start: entry.start,
        end: entry.end,
        location: entry.location || '',
      };
      const list = courses.get(name).slots;
      const exists = list.some(
        (item) =>
          item.weekday === slot.weekday &&
          item.start === slot.start &&
          item.end === slot.end &&
          item.location === slot.location,
      );
      if (!exists) list.push(slot);
    }
  }

  const list = [...courses.values()].map((course) => ({
    ...course,
    slots: course.slots.sort(
      (a, b) =>
        a.weekday - b.weekday || a.start.localeCompare(b.start),
    ),
  }));

  return {
    term: termForWeek(week),
    week,
    courses: list,
  };
}

export function isSundayAfterSyncHour(now = new Date()) {
  return now.getDay() === 0 && now.getHours() >= SYNC_HOUR;
}

/**
 * 同步一次。失败不抛异常，返回结构化结果，方便日志/接口展示。
 * force=true 时跳过「周日 10 点后」和「同一周已上传」的限制。
 */
export async function syncNextWeekSchedule({
  force = false,
  now = new Date(),
} = {}) {
  const cfg = recordingShareConfig();
  if (!cfg.configured) {
    return { status: 'skipped', reason: 'RECORDING_SHARE_TOKEN 未配置' };
  }

  const snapshot = readSnapshot(NEXT_SNAPSHOT);
  if (!snapshot || !Array.isArray(snapshot.days) || !snapshot.days.length) {
    return { status: 'skipped', reason: `${NEXT_SNAPSHOT} 不存在或为空` };
  }

  const expectedWeek = nextMondayKey(now);
  if (snapshot.weekStart !== expectedWeek) {
    return {
      status: 'skipped',
      reason: `快照周次 ${snapshot.weekStart} 不是下一周 ${expectedWeek}`,
    };
  }

  if (!force && !isSundayAfterSyncHour(now)) {
    return { status: 'skipped', reason: '还没到周日 10:00' };
  }

  const state = readSnapshot(STATE_SNAPSHOT);
  // 只在「同一个周日」内幂等：手动/测试提前传过同一周，周日仍会再传一次，
  // 用当天 9 点采集器写的最新快照覆盖；周日传成功后，当天后续检查直接跳过。
  const syncedOn = state?.syncedAt
    ? localDateKey(new Date(state.syncedAt))
    : null;
  if (
    !force &&
    state?.ok &&
    state?.week === snapshot.weekStart &&
    syncedOn === localDateKey(now)
  ) {
    return {
      status: 'skipped',
      reason: `下周 ${snapshot.weekStart} 今天已同步过`,
      state,
    };
  }

  const payload = buildSchedulePayload(snapshot);
  if (!payload.courses.length) {
    return { status: 'skipped', reason: '下周没有可上传的课程' };
  }

  try {
    const response = await rsFetch('/me/schedule', {
      method: 'PUT',
      body: payload,
      timeout: 60000,
    });
    const result = {
      status: 'submitted',
      week: snapshot.weekStart,
      coursesSent: payload.courses.length,
      slotsSent: payload.courses.reduce(
        (sum, course) => sum + course.slots.length,
        0,
      ),
      coursesAccepted: Array.isArray(response?.courses)
        ? response.courses.length
        : null,
      slotsAccepted: Array.isArray(response?.courses)
        ? response.courses.reduce(
            (sum, course) =>
              sum + (Array.isArray(course.canonical_slots)
                ? course.canonical_slots.length
                : 0),
            0,
          )
        : null,
    };
    writeSnapshot(STATE_SNAPSHOT, {
      ...result,
      ok: true,
      syncedAt: new Date().toISOString(),
      snapshotFetchedAt: snapshot.fetchedAt || null,
    });
    console.log('[recording-share-schedule] synced', result);
    return result;
  } catch (error) {
    const failure = {
      status: 'failed',
      week: snapshot.weekStart,
      error: error?.message || String(error),
      upstreamStatus: error?.status || null,
      detail: error?.detail || null,
    };
    writeSnapshot(STATE_SNAPSHOT, {
      ...failure,
      ok: false,
      attemptedAt: new Date().toISOString(),
      snapshotFetchedAt: snapshot.fetchedAt || null,
    });
    console.error('[recording-share-schedule] sync failed', failure);
    return failure;
  }
}

export function scheduleSyncStatus(now = new Date()) {
  const snapshot = readSnapshot(NEXT_SNAPSHOT);
  const state = readSnapshot(STATE_SNAPSHOT);
  return {
    configured: recordingShareConfig().configured,
    now: now.toISOString(),
    expectedWeek: nextMondayKey(now),
    due: isSundayAfterSyncHour(now),
    snapshot: snapshot
      ? {
          weekStart: snapshot.weekStart || null,
          weekEnd: snapshot.weekEnd || null,
          fetchedAt: snapshot.fetchedAt || null,
          total: snapshot.total ?? null,
          courses: snapshot.courses ?? null,
          days: Array.isArray(snapshot.days) ? snapshot.days.length : 0,
        }
      : null,
    state: state || null,
  };
}

let started = false;
let running = false;

/** 启动每周日的自动同步（每 10 分钟检查一次，周日 10 点后执行）。 */
export function startRecordingShareScheduleWorker() {
  if (started) return;
  started = true;

  const tick = async () => {
    if (running || !isSundayAfterSyncHour(new Date())) return;
    running = true;
    try {
      await syncNextWeekSchedule();
    } catch (error) {
      console.error('[recording-share-schedule] worker error', error);
    } finally {
      running = false;
    }
  };

  // 避开应用启动最忙的一段时间，也给 9 点的采集器留出写快照的时间。
  setTimeout(tick, 45 * 1000).unref?.();
  setInterval(tick, RETRY_MS).unref?.();
  console.log('[recording-share-schedule] worker started');
}