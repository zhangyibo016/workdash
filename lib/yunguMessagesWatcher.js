/**
 * lib/yunguMessagesWatcher.js — 云谷课堂（站内信）新消息提醒。
 *
 * 数据源：采集器每 10 分钟写的 yungu-data/messages.json（只有未读消息）。
 * 做法：记住上一轮见过的 messageId，新 id 逐条推送；一条消息一个 dedupe_key。
 * 首次启动只建立基线，不把历史未读一次性推爆。
 * 22:00–08:00 静默：消息仍然留在铃铛里，只是不推送。
 */

import { readSnapshot, writeSnapshot } from './yungu/snapshots.js';
import { unreadEntries, messageTypeLabel } from './yungu/messages.js';
import { notifyOnce, markNotified, isQuietHours } from './notify.js';

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const START_DELAY_MS = 40 * 1000;
const SEEN_FILE = 'notify-messages-seen.json';
const MAX_SEEN = 500;

let intervalId = null;

function readSeen() {
  const snapshot = readSnapshot(SEEN_FILE);
  return Array.isArray(snapshot?.ids) ? snapshot.ids : null;
}

function writeSeen(ids) {
  writeSnapshot(SEEN_FILE, { ids: ids.slice(-MAX_SEEN), updatedAt: new Date().toISOString() });
}

function excerpt(text, max = 80) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export async function checkYunguMessages() {
  const snapshot = readSnapshot('messages.json');
  const entries = unreadEntries(snapshot);
  if (!entries.length) return { sent: 0 };

  const ids = entries
    .map((m) => Number(m?.messageId))
    .filter((n) => Number.isFinite(n));

  const seen = readSeen();
  if (seen === null) {
    // 第一次运行：当前未读视为基线，不推送。
    writeSeen(ids);
    console.log(`[notify:yungu] 建立基线：${ids.length} 条未读不推送`);
    return { sent: 0, baseline: ids.length };
  }

  const seenSet = new Set(seen);
  const fresh = entries.filter((m) => {
    const id = Number(m?.messageId);
    return Number.isFinite(id) && !seenSet.has(id);
  });

  let sent = 0;
  const handled = new Set(seen);

  for (const message of fresh.slice(0, 5)) {
    const id = Number(message.messageId);
    const label = messageTypeLabel(message.messageType);
    const title = `云谷课堂 · ${label}`;
    const body = `${message.title || label}${
      message.content ? `：${excerpt(message.content)}` : ''
    }`;
    const key = `yungu:msg:${id}`;

    if (isQuietHours()) {
      // 静默期直接记成已处理，消息还在铃铛里，不早上补推。
      await markNotified({ key, kind: 'yungu', title, body, url: '/yungu/messages' });
      handled.add(id);
      continue;
    }

    const result = await notifyOnce({
      key,
      kind: 'yungu',
      title,
      body,
      url: '/yungu/messages',
    });
    if (result.sent > 0) sent += 1;
    // 投递失败时 notified 会删台账，这里不记为已见，下一轮重试。
    if (result.sent > 0 || result.skipped === 'duplicate') handled.add(id);
  }

  writeSeen([...handled]);
  return { sent };
}

async function tick() {
  try {
    await checkYunguMessages();
  } catch (error) {
    console.error('[notify:yungu] 检查站内信失败:', error?.message || error);
  }
}

export function startYunguMessagesWatcher() {
  if (intervalId) return;
  console.log('[notify:yungu] 云谷站内信提醒 worker 已启动（每 5 分钟）');
  setTimeout(tick, START_DELAY_MS);
  intervalId = setInterval(tick, CHECK_INTERVAL_MS);
}

export function stopYunguMessagesWatcher() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
}