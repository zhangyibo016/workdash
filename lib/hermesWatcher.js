/**
 * lib/hermesWatcher.js — Hermes 任务完成提醒（WorkDash 不在前台时也收得到）。
 *
 * Hermes 网关的 WebSocket 是「一条连接绑定一个会话」，没有全量事件订阅，
 * 因此在服务端轮询 REST：GET /api/sessions。
 *
 * 完成判定：某个会话的 message_count 比上次多、last_activity_at 已安静至少
 * 25 秒，且**最后一条消息是带正文、没有待执行工具调用的助手消息**。
 * 只看向计数会在长任务中途反复推送（每个工具调用都会 +1 条消息）。
 *
 * 完成后的 20 秒内，如果任意设备上报过用户操作（点击/键盘/触摸），
 * 所有设备都不推送；否则照常推送，由 service worker 按设备可见性决定是否弹出。
 *
 * 微信渠道（source=weixin）的会话跳过：用户要求「通过微信下达的任务不提醒」。
 */

import { getHermesConfig } from './hermes/config.js';
import { readSnapshot, writeSnapshot } from './yungu/snapshots.js';
import { notifyOnce, markNotified, isQuietHours } from './notify.js';
import { hadActivityBetween } from './activity.js';

const CHECK_INTERVAL_MS = 60 * 1000;
const START_DELAY_MS = 75 * 1000;
const IDLE_SETTLE_MS = 25 * 1000;
const INTERACTION_WINDOW_MS = 20 * 1000;
const STATE_FILE = 'notify-hermes.json';
const SKIP_SOURCES = new Set(['weixin']);

let intervalId = null;

function readState() {
  const snapshot = readSnapshot(STATE_FILE);
  const sessions = snapshot?.sessions;
  return sessions && typeof sessions === 'object' ? sessions : null;
}

function writeState(sessions) {
  writeSnapshot(STATE_FILE, { sessions, updatedAt: new Date().toISOString() });
}

async function fetchSessions(config) {
  const res = await fetch(`${config.dashboardUrl}/api/sessions?limit=30`, {
    headers: {
      Authorization: `Bearer ${config.sessionToken}`,
      Accept: 'application/json',
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (Array.isArray(data?.sessions)) return data.sessions;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

function isSkipped(session) {
  if (session.archived || session.hidden) return true;
  if (SKIP_SOURCES.has(session.source) || SKIP_SOURCES.has(session.created_source)) {
    return true;
  }
  return false;
}

/**
 * 取会话的最后一条消息。message_count 在长任务里会多次增加（工具调用每一步
 * 都算一条），只看计数会在任务中途反复推送。
 */
async function fetchLastMessage(config, sessionId) {
  const res = await fetch(
    `${config.dashboardUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=1&order=latest`,
    {
      headers: {
        Authorization: `Bearer ${config.sessionToken}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!res.ok) return null;
  const data = await res.json();
  const messages = Array.isArray(data?.messages) ? data.messages : [];
  return messages[messages.length - 1] || null;
}

/**
 * 一轮任务真正结束：最后一条是助手消息，且没有待执行的工具调用、正文非空。
 * 中途的助手消息通常带 tool_calls（还要继续跑），最后一条也可能是 tool。
 */
function isTurnComplete(message) {
  if (!message || message.role !== 'assistant') return false;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    return false;
  }
  return typeof message.content === 'string' && message.content.trim().length > 0;
}

export async function checkHermesSessions({ now = new Date() } = {}) {
  const config = getHermesConfig();
  if (!config.configured) return { sent: 0, skipped: 'not-configured' };

  let sessions;
  try {
    sessions = await fetchSessions(config);
  } catch (error) {
    console.error('[notify:hermes] 读取会话失败:', error?.message || error);
    return { sent: 0, error: true };
  }

  const previous = readState();
  if (previous === null) {
    const baseline = {};
    for (const session of sessions) {
      if (isSkipped(session)) continue;
      baseline[session.id] = { mc: Number(session.message_count) || 0 };
    }
    writeState(baseline);
    console.log(`[notify:hermes] 建立基线：${Object.keys(baseline).length} 个会话不推送`);
    return { sent: 0, baseline: Object.keys(baseline).length };
  }

  const nextState = { ...previous };
  let sent = 0;

  for (const session of sessions) {
    if (isSkipped(session)) continue;
    const id = session.id;
    const mc = Number(session.message_count) || 0;
    const lastActivity = Number(session.last_activity_at) || 0;
    const prev = previous[id];

    if (!prev) {
      nextState[id] = { mc };
      continue;
    }

    if (mc <= (prev.mc || 0)) {
      nextState[id] = { mc };
      continue;
    }

    // 有新增消息，但可能还在跑：等活动安静下来再判断完成。
    const idleMs = now.getTime() - lastActivity * 1000;
    if (lastActivity && idleMs < IDLE_SETTLE_MS) continue;

    // 计数增加不等于任务完成：长任务里每个工具调用都会加一条消息。
    // 只有最后一条是「带正文、无待执行工具调用」的助手消息才算一轮结束。
    let lastMessage = null;
    try {
      lastMessage = await fetchLastMessage(config, id);
    } catch (error) {
      console.warn('[notify:hermes] 读取最后一条消息失败:', error?.message || error);
    }
    if (!isTurnComplete(lastMessage)) continue;

    const completedAt =
      Math.round(Number(lastMessage.timestamp) * 1000) ||
      (lastActivity ? lastActivity * 1000 : 0);

    const title = session.parent_session_id
      ? 'Hermes 后台任务完成'
      : 'Hermes 任务完成';
    const name = String(session.title || '').trim() || '会话';
    const body = `${name} 已完成`;
    const key = `hermes:${id}:${mc}`;

    const url = `/chat?session=${encodeURIComponent(id)}&chatMode=hermes`;

    if (isQuietHours(now)) {
      await markNotified({
        key,
        kind: 'hermes',
        title,
        body,
        url,
      });
      nextState[id] = { mc };
      continue;
    }

    // 完成后的 20 秒内用户操作过 WorkDash（任意设备）：说明人就在应用里，
    // 所有设备都不再推。记一笔台账，避免离开后补推旧结果。
    if (
      completedAt > 0 &&
      hadActivityBetween(completedAt, completedAt + INTERACTION_WINDOW_MS)
    ) {
      await markNotified({ key, kind: 'hermes', title, body, url });
      nextState[id] = { mc };
      continue;
    }

    const result = await notifyOnce({
      key,
      kind: 'hermes',
      title,
      body,
      url,
      silentIfVisible: true,
    });
    if (result.sent > 0) sent += 1;
    if (result.sent > 0 || result.skipped === 'duplicate') {
      nextState[id] = { mc };
    }
  }

  writeState(nextState);
  return { sent };
}

async function tick() {
  try {
    await checkHermesSessions();
  } catch (error) {
    console.error('[notify:hermes] 检查失败:', error?.message || error);
  }
}

export function startHermesWatcher() {
  if (intervalId) return;
  console.log('[notify:hermes] Hermes 完成提醒 worker 已启动（每分钟）');
  setTimeout(tick, START_DELAY_MS);
  intervalId = setInterval(tick, CHECK_INTERVAL_MS);
}

export function stopHermesWatcher() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
}