/**
 * lib/taskReminder.js — 「任务还有 10 分钟到期」提醒 worker。
 *
 * 规则：
 *   - 每分钟扫一次，命中 when_date <= now + 10min 的未完成任务；
 *   - 每个到期时间只提醒一次（tasks.reminded_for 记录触发时的 when_date）；
 *   - 任务改期后 when_date 变化，会重新提醒；
 *   - 只有真正投递成功才写 reminded_for，没有订阅/未配置时留空，下次继续尝试；
 *   - 逾期任务（应用停机错过窗口）补提醒一次，标题为「任务已到期」。
 *
 * 这里刻意全部走原生 SQL（$queryRaw / $executeRaw）：
 *   1. reminded_for 不是 Prisma 模型字段也能用，不受 generate 缓存影响；
 *   2. 更新不走 update()，避免 @updatedAt 把 updated_at 顶到现在，
 *      否则 autoArchiver 的「30 天未更新」判断永远不会命中。
 */

import prisma from './db.js';
import { sendToAllSubscriptions } from './push.js';
import { isQuietHours } from './notify.js';

const CHECK_INTERVAL_MS = 60 * 1000;
const LEAD_MS = 10 * 60 * 1000;
const CLOSED_STATUSES = new Set(['done', 'archived']);

let intervalId = null;

function isOpen(task) {
  return !CLOSED_STATUSES.has(String(task.status || '').trim().toLowerCase());
}

function needsReminder(task) {
  if (!task.whenDate) return false;
  if (!task.remindedFor) return true;
  const reminded = new Date(task.remindedFor).getTime();
  return reminded !== new Date(task.whenDate).getTime();
}

export async function checkAndNotify({ now = new Date() } = {}) {
  // 夜间静默：不发送、也不写 reminded_for。任务在早上会作为「已到期」补提醒一次。
  if (isQuietHours(now)) return { sent: 0, skipped: 'quiet-hours' };

  const horizon = new Date(now.getTime() + LEAD_MS);

  const candidates = await prisma.$queryRaw`
    SELECT
      t.id,
      t.title,
      t.status,
      t.when_date  AS "whenDate",
      t.reminded_for AS "remindedFor"
    FROM tasks t
    JOIN notes n ON n.id = t.note_id
    WHERE n.deleted_at IS NULL
      AND t.when_date IS NOT NULL
      AND t.when_date <= ${horizon}
    ORDER BY t.when_date ASC
    LIMIT 200
  `;

  const due = candidates
    .filter(isOpen)
    .filter(needsReminder)
    .slice(0, 10);

  if (due.length === 0) return { sent: 0 };

  let sent = 0;
  for (const task of due) {
    const minutesLeft = Math.round(
      (new Date(task.whenDate).getTime() - now.getTime()) / 60000,
    );
    const overdue = minutesLeft <= 0;
    const title = overdue ? '任务已到期' : '任务即将到期';
    const body = overdue
      ? task.title
      : `${task.title}（还有约 ${minutesLeft} 分钟）`;

    const result = await sendToAllSubscriptions({
      title,
      body,
      url: '/kanban',
    });

    if (result.sent <= 0) {
      // 没有可用订阅或未配置：不标记，下一分钟继续尝试。
      break;
    }

    await prisma.$executeRaw`
      UPDATE tasks SET reminded_for = ${task.whenDate} WHERE id = ${task.id}
    `;
    sent += 1;
    console.log(`[reminder] 已提醒: ${task.title} (${minutesLeft}min)`);
  }

  return { sent };
}

async function tick() {
  try {
    await checkAndNotify();
  } catch (err) {
    console.error('[reminder] 检查任务失败:', err?.message || err, err);
  }
}

export function startTaskReminder() {
  if (intervalId) return;
  console.log('[reminder] 任务到期提醒 worker 已启动（每分钟检查，提前 10 分钟）');
  setTimeout(tick, 20_000);
  intervalId = setInterval(tick, CHECK_INTERVAL_MS);
}

export function stopTaskReminder() {
  if (intervalId) {
    clearInterval(intervalId);
    console.error('[reminder] 任务到期提醒 worker 已停止');
    intervalId = null;
  }
}