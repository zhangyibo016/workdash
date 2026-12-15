/**
 * lib/mcp/actionExecutors.js — Heavy implementations of the gated write
 * actions. Loaded lazily (only when the browser decision route executes an
 * approved action), so the whitelist metadata stays importable without
 * DATABASE_URL / dws / Prisma pulls.
 *
 * Every function here receives pre-validated `args` (argSchema passed in
 * compile time) — but each still guards its own invariants (existence,
 * enum membership, size) because validation lives in metadata land.
 */

import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { normalizeCreateInput, normalizePatchInput } from '@/lib/caldav/payload';
import {
  createLocalEvent,
  deleteLocalEvent,
  findLocalEventByUid,
  updateLocalEvent,
  localEventToJson,
} from '@/lib/localCalendar';
import { ensureUniqueFilename, writeNote } from '@/lib/vault';
import {
  cancelMeetingJob,
  findMeetingJob,
  requeueMeetingJob,
} from '@/lib/meetingPipeline/jobsDb';
import { enqueueMeetingJob } from '@/lib/meetingPipeline/job';
import { processJobEntityUpdates } from '@/lib/meetingPipeline/entityUpdates';
import { enqueueWriteBack } from '@/lib/syncWorker';
import { sendMail } from '@/lib/mail/send';
import {
  addCalendarAttendees,
  addCalendarRooms,
  createCalendarEvent,
  deleteCalendarEvent,
  getCalendarEvent,
  removeCalendarAttendees,
  removeCalendarRooms,
  updateCalendarEvent,
} from '@/lib/dingtalk/calendarCli';
import {
  IDEA_SCORES,
  IDEA_STATUSES,
  TASK_PRIORITIES,
  TASK_STATUSES,
} from '@/lib/domain';
import prisma from '@/lib/db';

const DWS_PATH = process.env.DWS_PATH || 'dws';
const MAX_TEXT_LENGTH = 4000;

function bad(message, reason = 'bad_args') {
  const error = new Error(message);
  error.reason = reason;
  return error;
}

function parseDateOnly(value) {
  if (!value) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw bad('whenDate 必须是 YYYY-MM-DD');
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) throw bad('whenDate 不是有效日期');
  return parsed;
}

export async function executeCalendarCreate(args) {
  const normalized = normalizeCreateInput({
    summary: args.summary,
    start: args.start,
    end: args.end,
    allDay: args.allDay,
    description: args.description,
    location: args.location,
  });
  if (normalized.error) throw bad(normalized.error);
  const record = await createLocalEvent({
    uid: randomUUID(),
    ...normalized.value,
  });
  return { event: localEventToJson(record) };
}

export async function executeCalendarUpdate(args) {
  const current = await findLocalEventByUid(args.uid);
  if (!current) throw bad(`事件不存在：${args.uid}`, 'unknown');
  const normalized = normalizePatchInput(
    {
      summary: args.summary,
      start: args.start,
      end: args.end,
      allDay: args.allDay,
      description: args.description,
      location: args.location,
    },
    current,
  );
  if (normalized.error) throw bad(normalized.error);
  const updated = await updateLocalEvent(args.uid, normalized.value);
  return { event: localEventToJson(updated) };
}

export async function executeCalendarDelete(args) {
  const current = await findLocalEventByUid(args.uid);
  if (!current) throw bad(`事件不存在：${args.uid}`, 'unknown');
  await deleteLocalEvent(args.uid);
  return { deleted: true, uid: args.uid };
}

export async function executeDingtalkCalendarCreate(args) {
  return createCalendarEvent(args);
}

export async function executeDingtalkCalendarUpdate(args) {
  return updateCalendarEvent(args);
}

export async function executeDingtalkCalendarDelete(args) {
  return deleteCalendarEvent(args);
}

export async function executeDingtalkCalendarAttendeeAdd(args) {
  return addCalendarAttendees(args);
}

export async function executeDingtalkCalendarAttendeeDelete(args) {
  return removeCalendarAttendees(args);
}

/**
 * 钉钉只允许给「有结束日期」的循环系列订会议室：noEnd / numbered 都会失败。
 * 这里先读一次日程，把服务端错误提前成可读的拒绝原因。
 */
async function assertRoomBookingAllowed(eventId, calendarId) {
  const { event } = await getCalendarEvent({ id: eventId, calendarId });
  if (!event) throw bad(`日程不存在：${eventId}`, 'unknown');
  if (event.status === 'cancelled') {
    throw bad('日程已取消，不能预订会议室', 'conflict');
  }
  if (event.recurrence) {
    const rangeType = event.recurrence?.range?.type ?? event.recurrence?.rangeType;
    if (rangeType !== 'endDate') {
      throw bad(
        '循环日程必须有结束日期（rangeType=endDate）才能订会议室；noEnd / numbered 不行，请先把循环改成 endDate',
      );
    }
  }
}

export async function executeDingtalkCalendarRoomAdd(args) {
  await assertRoomBookingAllowed(args.event, args.calendarId);
  return addCalendarRooms(args);
}

export async function executeDingtalkCalendarRoomDelete(args) {
  return removeCalendarRooms(args);
}

export async function executeVaultWrite(args) {
  if (!/\.md$/i.test(args.path)) throw bad('笔记路径必须以 .md 结尾');
  await writeNote(args.path, args.content);
  return { wrote: true, path: args.path, bytes: args.content.length };
}

export async function executeVaultCreate(args) {
  const path = await ensureUniqueFilename(args.directory || '', args.filename);
  await writeNote(path, args.content);
  return { created: true, path, bytes: args.content.length };
}

function dwsSend(args) {
  return new Promise((resolve, reject) => {
    execFile(
      DWS_PATH,
      args,
      { timeout: 30000, env: { ...process.env, HOME: process.env.HOME || '/root' } },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr?.trim() || error.message));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

export async function executeDingtalkSend(args) {
  if (args.text.length > MAX_TEXT_LENGTH) {
    throw bad(`消息过长（最多 ${MAX_TEXT_LENGTH} 字）`, 'too_large');
  }
  const stdout = await dwsSend([
    'chat',
    'message',
    'send',
    '--conversation-id',
    args.openConversationId,
    '--content',
    args.text,
    '--yes',
  ]);
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = { raw: stdout };
  }
  return { sent: true, result: parsed };
}

export async function executeMailSend(args) {
  try {
    return await sendMail({
      to: args.to,
      cc: args.cc,
      subject: args.subject,
      text: args.text,
    });
  } catch (error) {
    if (error?.code === 'not_configured') {
      throw bad('邮箱未配置（MAIL_ACCOUNT / MAIL_PASSWORD_FILE）', 'not_configured');
    }
    if (error?.code === 'bad_args') throw bad(error.message, 'bad_args');
    throw bad(`发信失败：${error?.message || error}`, 'send_failed');
  }
}

export async function executeMeetingsCancelJob(args) {
  const job = await cancelMeetingJob(args.jobId);
  if (!job) throw bad(`任务不存在或已不在可取消状态：${args.jobId}`, 'unknown');
  return { jobId: job.id, status: job.status, step: job.step };
}

export async function executeMeetingsRequeueJob(args) {
  const job = await requeueMeetingJob(args.jobId);
  if (!job) {
    throw bad(`任务不存在、不在失败/取消状态或没有音频可重跑：${args.jobId}`, 'unknown');
  }
  enqueueMeetingJob();
  return { jobId: job.id, status: 'queued' };
}

export async function executeMeetingsApplyEntityUpdates(args) {
  const job = await findMeetingJob(args.jobId);
  if (!job) throw bad(`任务不存在：${args.jobId}`, 'unknown');
  if (!job.analysisJson) throw bad('该任务没有可应用的实体分析', 'no_analysis');
  const result = await processJobEntityUpdates(job, { mode: 'apply' });
  return { jobId: job.id, ...result };
}

export async function executeTaskUpdate(args) {
  const task = await prisma.task.findFirst({
    where: { id: args.id, note: { deletedAt: null } },
    include: { note: true },
  });
  if (!task) throw bad(`任务不存在：${args.id}`, 'unknown');

  const dbUpdates = {};
  const writebackUpdates = {};
  const events = [];

  if (args.status !== undefined && args.status !== task.status) {
    if (!TASK_STATUSES.includes(args.status)) throw bad('无效的任务状态');
    dbUpdates.status = args.status;
    writebackUpdates.status = args.status;
    events.push({
      eventType: 'status_change',
      field: 'status',
      oldValue: task.status || '',
      newValue: args.status,
    });
  }

  if (args.priority !== undefined && args.priority !== task.priority) {
    if (!TASK_PRIORITIES.includes(args.priority)) throw bad('无效的任务优先级');
    dbUpdates.priority = args.priority;
    writebackUpdates.priority = args.priority;
    events.push({
      eventType: 'priority_change',
      field: 'priority',
      oldValue: task.priority || '',
      newValue: args.priority,
    });
  }

  if (args.project !== undefined && args.project !== task.project) {
    const project = args.project ?? null;
    dbUpdates.project = project;
    writebackUpdates.project = project;
    events.push({
      eventType: 'project_change',
      field: 'project',
      oldValue: task.project || '',
      newValue: project,
    });
  }

  if (args.whenDate !== undefined) {
    const parsed = parseDateOnly(args.whenDate);
    const incoming = parsed ? parsed.toISOString() : null;
    const current = task.whenDate ? new Date(task.whenDate).toISOString() : null;
    if (incoming !== current) {
      dbUpdates.whenDate = parsed;
      writebackUpdates.when = args.whenDate;
      events.push({
        eventType: 'date_change',
        field: 'when_date',
        oldValue: task.whenDate ? task.whenDate.toISOString() : '',
        newValue: args.whenDate,
      });
    }
  }

  if (Object.keys(dbUpdates).length === 0) {
    return { changed: false, task };
  }

  if (Object.keys(writebackUpdates).length > 0) {
    const syncResult = await enqueueWriteBack({
      noteId: task.note.id,
      fields: writebackUpdates,
      source: 'mcp',
    });
    if (!syncResult?.success) {
      throw bad(syncResult?.error || '笔记写回失败', syncResult?.conflict ? 'conflict' : 'writeback');
    }
  }

  const [updated] = await prisma.$transaction([
    prisma.task.update({
      where: { id: task.id },
      data: dbUpdates,
      include: { note: { select: { filepath: true } } },
    }),
    ...(events.length > 0
      ? [
          prisma.taskEvent.createMany({
            data: events.map((e) => ({ taskId: task.id, ...e, source: 'mcp' })),
          }),
        ]
      : []),
  ]);

  return { changed: true, task: updated };
}

export async function executeIdeaUpdate(args) {
  const idea = await prisma.idea.findFirst({
    where: { id: args.id, note: { deletedAt: null } },
    include: { note: true },
  });
  if (!idea) throw bad(`灵感不存在：${args.id}`, 'unknown');

  const dbUpdates = {};
  const writebackUpdates = {};

  if (args.status !== undefined && args.status !== idea.status) {
    if (!IDEA_STATUSES.includes(args.status)) throw bad('无效的灵感状态');
    dbUpdates.status = args.status;
    writebackUpdates.status = args.status;
  }

  if (args.domain !== undefined && args.domain !== idea.domain) {
    const domain = args.domain ?? null;
    dbUpdates.domain = domain;
    writebackUpdates.domain = domain;
  }

  for (const key of ['impact', 'effort']) {
    if (args[key] !== undefined && args[key] !== idea[key]) {
      const value = args[key] ?? null;
      if (value !== null && !IDEA_SCORES.includes(value)) {
        throw bad(`无效的灵感 ${key} 评分`);
      }
      dbUpdates[key] = value;
      writebackUpdates[key] = value;
    }
  }

  if (Object.keys(dbUpdates).length === 0) {
    return { changed: false, idea };
  }

  if (Object.keys(writebackUpdates).length > 0) {
    const syncResult = await enqueueWriteBack({
      noteId: idea.note.id,
      fields: writebackUpdates,
      source: 'mcp',
    });
    if (!syncResult?.success) {
      throw bad(syncResult?.error || '笔记写回失败', syncResult?.conflict ? 'conflict' : 'writeback');
    }
  }

  const updated = await prisma.idea.update({
    where: { id: idea.id },
    data: dbUpdates,
    include: { note: { select: { filepath: true } } },
  });

  return { changed: true, idea: updated };
}