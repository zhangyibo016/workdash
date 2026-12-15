/**
 * lib/transcriptWatcher.js — 纪要中心（课堂录音任务）变更提醒。
 *
 * 数据源：recording-share 的 /tasks（与 /transcript-center 页面同源）。
 * 提醒三类事件：
 *   1. 新任务         rs:new:<id>
 *   2. 任务信息变化   rs:chg:<id>:<内容指纹>（课程/节次/起止/截止时间）
 *   3. 截止前 30 分钟 rs:due:<id>:<deadline_at>
 *
 * 首次启动只建立基线；之后每 5 分钟对比一次。22:00–08:00 静默。
 */

import crypto from 'node:crypto';
import { rsFetch, recordingShareConfig } from './recordingShare.js';
import { readSnapshot, writeSnapshot } from './yungu/snapshots.js';
import { notifyOnce, markNotified, isQuietHours } from './notify.js';

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const START_DELAY_MS = 60 * 1000;
const DUE_LEAD_MS = 30 * 60 * 1000;
const STATE_FILE = 'notify-transcript.json';
const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;

let intervalId = null;

function fingerprint(task) {
  const raw = [
    task.course_name,
    task.section_code,
    task.starts_at,
    task.ends_at,
    task.deadline_at,
  ].join('|');
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12);
}

function bjText(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() + BJ_OFFSET_MS).toISOString().slice(11, 16);
}

function dayText(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() + BJ_OFFSET_MS).toISOString().slice(5, 10);
}

function taskLine(task) {
  const course = task.course_name || '未命名课程';
  const day = dayText(task.starts_at);
  const start = bjText(task.starts_at);
  const end = bjText(task.ends_at);
  const time = start ? `${start}${end ? `-${end}` : ''}` : '';
  return [course, day, time].filter(Boolean).join(' ');
}

function readState() {
  const snapshot = readSnapshot(STATE_FILE);
  return snapshot?.tasks && typeof snapshot.tasks === 'object' ? snapshot.tasks : null;
}

function writeState(tasks) {
  writeSnapshot(STATE_FILE, {
    tasks,
    updatedAt: new Date().toISOString(),
  });
}

export async function checkTranscriptTasks({ now = new Date() } = {}) {
  const cfg = recordingShareConfig();
  if (!cfg.configured) return { sent: 0, skipped: 'not-configured' };

  const payload = await rsFetch('/tasks', { timeout: 20000 });
  const tasks = Array.isArray(payload) ? payload : [];
  const previous = readState();

  if (previous === null) {
    const baseline = {};
    for (const task of tasks) {
      baseline[task.id] = { fingerprint: fingerprint(task), status: task.status || '' };
    }
    writeState(baseline);
    console.log(`[notify:transcript] 建立基线：${tasks.length} 个任务不推送`);
    return { sent: 0, baseline: tasks.length };
  }

  const nextState = { ...previous };
  let sent = 0;

  for (const task of tasks) {
    const id = String(task.id);
    const status = task.status || 'assigned';
    const prev = previous[id];
    const fp = fingerprint(task);

    if (status === 'expired') {
      nextState[id] = { fingerprint: fp, status };
      continue;
    }

    const push = async ({ key, title, body }) => {
      if (isQuietHours(now)) {
        await markNotified({ key, kind: 'transcript', title, body, url: '/transcript-center' });
        return;
      }
      const result = await notifyOnce({
        key,
        kind: 'transcript',
        title,
        body,
        url: '/transcript-center',
      });
      if (result.sent > 0) sent += 1;
    };

    if (!prev) {
      await push({
        key: `rs:new:${id}`,
        title: '纪要中心 · 新任务',
        body: taskLine(task),
      });
    } else if (prev.fingerprint !== fp) {
      await push({
        key: `rs:chg:${id}:${fp}`,
        title: '纪要中心 · 任务变更',
        body: taskLine(task),
      });
    }

    if (status === 'assigned' && task.deadline_at) {
      const deadline = new Date(task.deadline_at).getTime();
      const diff = deadline - now.getTime();
      if (diff > 0 && diff <= DUE_LEAD_MS) {
        await push({
          key: `rs:due:${id}:${task.deadline_at}`,
          title: '纪要即将超时',
          body: `${task.course_name || '录音任务'} 截止 ${bjText(task.deadline_at)}`,
        });
      }
    }

    nextState[id] = { fingerprint: fp, status };
  }

  writeState(nextState);
  return { sent };
}

async function tick() {
  try {
    await checkTranscriptTasks();
  } catch (error) {
    console.error('[notify:transcript] 检查纪要任务失败:', error?.message || error);
  }
}

export function startTranscriptWatcher() {
  if (intervalId) return;
  console.log('[notify:transcript] 纪要中心提醒 worker 已启动（每 5 分钟）');
  setTimeout(tick, START_DELAY_MS);
  intervalId = setInterval(tick, CHECK_INTERVAL_MS);
}

export function stopTranscriptWatcher() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
}