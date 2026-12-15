/**
 * lib/dashboard/worker.js — 早报定时生成。
 *
 * 只在每天固定的时间窗口里跑一次（默认 07:30），失败最多重试 3 次。
 * 首页不触发生成，所以「打开几次首页」与「烧几次强模型」完全解耦。
 *
 * 调度挂在 Next 的 instrumentation 里（与 taskReminder / promiseKeeper 同一套）。
 */

import { getSetting } from '@/lib/settings/resolve';
import { zonedParts, hmToMinutes } from './time';
import { generateDigest, readDigest } from './digest';
import { readState, writeState } from './board';
import { pruneOldFiles } from './store';

const TICK_MS = 5 * 60 * 1000;
const START_DELAY_MS = 90 * 1000;
const DEFAULT_DIGEST_TIME = '07:30';
const MAX_ATTEMPTS = 3;
const RETRY_GAP_MS = 20 * 60 * 1000;
/** 超过这个点还没生成就不再补（避免晚上突然弹一份「早报」）。 */
const LATEST_WINDOW = 12 * 60;

let started = false;

export function startDashboardWorker() {
  if (started) return;
  started = true;
  const timer = setInterval(() => {
    tick().catch((error) => console.warn('[dashboard] worker tick failed:', error?.message || error));
  }, TICK_MS);
  timer.unref?.();
  setTimeout(() => {
    tick().catch((error) => console.warn('[dashboard] worker start failed:', error?.message || error));
  }, START_DELAY_MS).unref?.();
  console.log('[dashboard] 早报 worker 已启动');
}

async function tick() {
  await maybeGenerateDigest();
  await pruneOldFiles({ keepDays: 14 });
}

/**
 * 到点且今天还没有早报时生成一份；失败按间隔重试。
 * @param {{now?: Date, force?: boolean}} [options]
 */
export async function maybeGenerateDigest({ now = new Date(), force = false } = {}) {
  const timeZone = await resolveTimeZone();
  const z = zonedParts(now, timeZone);
  const digestTime = await resolveDigestTime();
  const target = hmToMinutes(digestTime) ?? hmToMinutes(DEFAULT_DIGEST_TIME);

  if (!force) {
    if (z.minutes < target || z.minutes > LATEST_WINDOW) return null;
  }

  const existing = await readDigest(z.dateStr);
  if (existing) return existing;

  const state = await readState();
  const digestState =
    state.digest && state.digest.date === z.dateStr
      ? state.digest
      : { date: z.dateStr, attempts: 0, lastAttemptAt: null, ok: false };

  if (!force) {
    if (digestState.attempts >= MAX_ATTEMPTS) return null;
    if (
      digestState.lastAttemptAt &&
      Date.now() - Number(digestState.lastAttemptAt) < RETRY_GAP_MS
    ) {
      return null;
    }
  }

  state.digest = {
    ...digestState,
    attempts: Number(digestState.attempts || 0) + 1,
    lastAttemptAt: Date.now(),
  };
  await writeState(state);

  const digest = await generateDigest({ now });
  if (digest) {
    state.digest = {
      date: z.dateStr,
      attempts: Number(digestState.attempts || 0) + 1,
      lastAttemptAt: Date.now(),
      ok: true,
      generatedAt: digest.generatedAt,
    };
    await writeState(state);
    console.log(`[dashboard] 早报已生成：${z.dateStr}`);
  } else {
    console.warn(`[dashboard] 早报生成失败（第 ${state.digest.attempts} 次）`);
  }
  return digest;
}

async function resolveTimeZone() {
  try {
    return (await getSetting('app.timezone')) || 'Asia/Shanghai';
  } catch {
    return process.env.APP_TIMEZONE || 'Asia/Shanghai';
  }
}

async function resolveDigestTime() {
  return process.env.DASHBOARD_DIGEST_TIME || DEFAULT_DIGEST_TIME;
}
