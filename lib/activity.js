/**
 * lib/activity.js — 「用户刚刚在 WorkDash 上操作过」的短期记录。
 *
 * 客户端只在真实的点击 / 键盘 / 触摸事件上上报（不跑定时器，最多 10 秒一次），
 * 服务端保留最近 5 分钟的少量时间戳。Hermes 完成提醒用它判断：
 * 完成后的 20 秒内用户是否就在 WorkDash 前面，是的话所有设备都不推。
 */

const RING_KEY = Symbol.for('workdash.activity.ring');
const MAX_AGE_MS = 5 * 60 * 1000;

function ring() {
  if (!globalThis[RING_KEY]) globalThis[RING_KEY] = [];
  return globalThis[RING_KEY];
}

export function noteActivity(at = Date.now()) {
  const list = ring();
  list.push(at);
  const cutoff = at - MAX_AGE_MS;
  let drop = 0;
  while (drop < list.length && list[drop] < cutoff) drop += 1;
  if (drop > 0) list.splice(0, drop);
}

export function hadActivityBetween(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
  return ring().some((at) => at >= startMs && at <= endMs);
}

export function lastActivityAt() {
  const list = ring();
  return list.length ? list[list.length - 1] : 0;
}
