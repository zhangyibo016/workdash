/**
 * lib/notify.js — 所有业务通知的统一出口。
 *
 * 规则：
 *   - 一个事件一个 dedupe_key，写进 notification_events（唯一索引）才算「第一次」；
 *     重复事件直接丢弃，容器重启/采集器重复扫描都不会二次轰炸。
 *   - 只有真正投递成功才保留台账；没有订阅/未配置时删掉，下一轮继续重试。
 *   - 22:00–08:00（北京时间）静默：直接返回 quiet-hours，不写台账、不推送。
 *     调用方自己决定静默时要不要把该事件标记为已处理。
 *   - 通知点击后落到 payload.url，由 service worker 的 notificationclick 处理。
 */

import prisma from './db.js';
import { sendToAllSubscriptions } from './push.js';

const QUIET_START_HOUR = 22;
const QUIET_END_HOUR = 8;
const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 北京时间小时（0–23）。容器时区不可靠，统一用 UTC+8 计算。 */
function beijingHour(date = new Date()) {
  return new Date(date.getTime() + BJ_OFFSET_MS).getUTCHours();
}

export function isQuietHours(date = new Date()) {
  const hour = beijingHour(date);
  return hour >= QUIET_START_HOUR || hour < QUIET_END_HOUR;
}

function logTag(kind) {
  return `[notify:${kind}]`;
}

/**
 * 推送一条「只此一次」的通知。
 *
 * @param {{
 *   key: string,
 *   kind?: string,
 *   title: string,
 *   body: string,
 *   url?: string,
 *   silentIfVisible?: boolean,
 * }} input
 * @returns {Promise<{sent:number,total:number,failed:number,pruned:number,skipped?:string}>}
 */
export async function notifyOnce({
  key,
  kind = 'general',
  title,
  body,
  url = '/',
  silentIfVisible = false,
}) {
  if (!key) throw new Error('notifyOnce: key is required');

  if (isQuietHours()) {
    return { sent: 0, total: 0, failed: 0, pruned: 0, skipped: 'quiet-hours' };
  }

  const inserted = await prisma.$executeRaw`
    INSERT INTO notification_events (id, dedupe_key, kind, title, body, url, created_at)
    VALUES (md5(random()::text || clock_timestamp()::text), ${key}, ${kind}, ${title}, ${body}, ${url}, now())
    ON CONFLICT (dedupe_key) DO NOTHING
  `;
  if (inserted === 0) {
    return { sent: 0, total: 0, failed: 0, pruned: 0, skipped: 'duplicate' };
  }

  const result = await sendToAllSubscriptions({
    title,
    body,
    url,
    tag: key,
    silentIfVisible,
  });

  if (result.sent <= 0) {
    // 没有订阅 / VAPID 未配置 / 全部失败：撤掉台账，下一轮再试。
    await prisma.$executeRaw`
      DELETE FROM notification_events WHERE dedupe_key = ${key}
    `;
    console.warn(
      `${logTag(kind)} 投递失败，稍后重试: ${title} (${result.skipped || 'no-delivery'})`,
    );
    return { ...result, skipped: result.skipped || 'undelivered' };
  }

  console.log(`${logTag(kind)} 已推送: ${title} → ${result.sent}/${result.total}`);
  return result;
}

/** 静默时段把事件标记为已处理，避免早上一次性补推一堆旧消息。 */
export async function markNotified({ key, kind = 'general', title = '', body = '', url = '/' }) {
  if (!key) return;
  await prisma.$executeRaw`
    INSERT INTO notification_events (id, dedupe_key, kind, title, body, url, created_at)
    VALUES (md5(random()::text || clock_timestamp()::text), ${key}, ${kind}, ${title}, ${body}, ${url}, now())
    ON CONFLICT (dedupe_key) DO NOTHING
  `;
}