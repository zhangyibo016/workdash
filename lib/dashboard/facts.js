/**
 * lib/dashboard/facts.js — 工作台建议的「事实层」。
 *
 * 只做读取与结构化，不做判断、不发 LLM。每个数据源独立 try/catch：
 * 一个源挂了不能把整屏建议拖下水（对应项标 ok:false，候选层自然跳过）。
 *
 * 事实一律是「可核对的原值」：时间、标题、链接、阈值。模型与规则层都只
 * 消费这份结构，不去猜。
 */

import prisma from '@/lib/db';
import { getSettings } from '@/lib/settings/resolve';
import { query as dingtalkQuery } from '@/lib/dingtalk/db';
import { query as mailQuery } from '@/lib/mail/db';
import { getSnapshot as getMonitorSnapshot } from '@/lib/monitor/systemMetrics';
import { summaryCounts, listProjectPipelineSummary } from '@/lib/gitlab/store';
import { isQuestion } from '@/lib/dingtalkMonitor/pulse';
import {
  readSnapshot,
  pendingEntries,
} from '@/lib/yungu/snapshots';
import { unreadEntries } from '@/lib/yungu/messages';
import { zonedParts, hmToMinutes, naiveToMs } from './time';

const BUDGET_TIMEOUT_MS = 4000;
const DINGTALK_WINDOW_HOURS = 30;

/**
 * @param {{now?: Date, timeZone?: string}} [options]
 */
export async function collectFacts({ now = new Date(), timeZone } = {}) {
  const startedAt = Date.now();
  const tz = timeZone || (await resolveTimeZone());
  const z = zonedParts(now, tz);

  const [yungu, tasks, dingtalk, mail, promises, budget, monitor, gitlab] =
    await Promise.all([
      settle(() => collectYungu(z)),
      settle(() => collectTasks(z, now)),
      settle(() => collectDingTalk(z, now)),
      settle(() => collectMail()),
      settle(() => collectPromises(now, z)),
      settle(() => collectBudget()),
      settle(() => collectMonitor()),
      settle(() => collectGitlab()),
    ]);

  const sections = { yungu, tasks, dingtalk, mail, promises, budget, monitor, gitlab };
  return {
    now: now.toISOString(),
    timeZone: tz,
    dateStr: z.dateStr,
    hm: z.hm,
    weekday: z.weekday,
    weekdayZh: z.weekdayZh,
    minutes: z.minutes,
    ...sections,
    meta: {
      durationMs: Date.now() - startedAt,
      failed: Object.entries(sections)
        .filter(([, value]) => !value?.ok)
        .map(([key]) => key),
    },
  };
}

async function resolveTimeZone() {
  try {
    const settings = await getSettings(['app.timezone']);
    return settings['app.timezone'] || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

/** 独立失败，不影响其他源。 */
async function settle(fn) {
  try {
    const value = await fn();
    return { ok: true, ...value };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

// ─────────────────────────── 云谷 ───────────────────────────

function collectYungu(z) {
  const tasksSnapshot = readSnapshot('tasks.json');
  const pending = pendingEntries(tasksSnapshot).map((task) => {
    const deadlineMs = Number(task.deadlineTimeMillis) || naiveToMs(task.deadline);
    const days =
      Number.isFinite(deadlineMs) && deadlineMs > 0
        ? Math.ceil((deadlineMs - Date.now()) / 86400000)
        : null;
    return {
      id: String(task.taskPublishId || task.title || ''),
      title: task.title || '未命名作业',
      course: task.courseName || null,
      deadline: task.deadline || null,
      deadlineMs: Number.isFinite(deadlineMs) ? deadlineMs : null,
      days,
      status: task.doTaskStatus || null,
    };
  });

  const scheduleSnapshot = readSnapshot('schedule.json');
  const days = Array.isArray(scheduleSnapshot.days) ? scheduleSnapshot.days : [];
  const today = days.find((day) => day.date === z.dateStr);
  const toCourse = (entry, dateStr = z.dateStr) => {
    const startMin = entryMinutes(entry.startTime, entry.start, z, dateStr);
    const endMin = entryMinutes(entry.endTime, entry.end, z, dateStr);
    return {
      name: entry.name || '课程',
      start: entry.start || (startMin != null ? minutesLabel(startMin) : null),
      end: entry.end || (endMin != null ? minutesLabel(endMin) : null),
      location: entry.location || null,
      startMin,
      endMin,
    };
  };
  const courses = (today?.entries || []).filter((entry) => entry.isCourse).map((entry) => toCourse(entry));

  const current = courses.find(
    (course) =>
      course.startMin != null &&
      course.endMin != null &&
      course.startMin <= z.minutes &&
      course.endMin > z.minutes,
  );
  const next = courses
    .filter((course) => course.startMin != null && course.startMin > z.minutes)
    .sort((a, b) => a.startMin - b.startMin)[0];

  // 明天第一节：晚上今天的课上完后，建议栏不至于完全没有课程信息。
  const tomorrowStr = new Date(Date.parse(`${z.dateStr}T00:00:00Z`) + 86400000)
    .toISOString()
    .slice(0, 10);
  const tomorrowFirst =
    (days.find((day) => day.date === tomorrowStr)?.entries || [])
      .filter((entry) => entry.isCourse)
      .map((entry) => toCourse(entry, tomorrowStr))
      .filter((course) => course.startMin != null)
      .sort((a, b) => a.startMin - b.startMin)[0] || null;

  const messagesSnapshot = readSnapshot('messages.json');
  const unread = unreadEntries(messagesSnapshot).length;

  const counts = tasksSnapshot.counts || {};
  const overdueCount = Number(counts.allDelayedCount || 0);

  return {
    pending,
    pendingCount: pending.length,
    dueTodayCount: Number(counts.dueTodayCount || 0),
    dueTomorrowCount: Number(counts.dueTomorrowCount || 0),
    overdueCount,
    unread,
    coursesToday: courses,
    currentCourse: current
      ? { ...current, minutesLeft: current.endMin - z.minutes }
      : null,
    nextCourse: next
      ? { ...next, minutesUntil: next.startMin - z.minutes }
      : null,
    tomorrowFirstCourse: tomorrowFirst,
    collectedAt: tasksSnapshot.fetchedAt || null,
  };
}

function entryMinutes(epochMs, hmValue, z, dateStr = z.dateStr) {
  const epoch = Number(epochMs);
  if (Number.isFinite(epoch) && epoch > 0) {
    const parts = zonedParts(new Date(epoch), z.timeZone);
    return parts.dateStr === dateStr ? parts.minutes : null;
  }
  return hmToMinutes(hmValue);
}

function minutesLabel(minutes) {
  const m = ((Number(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// ─────────────────────────── 看板待办 ───────────────────────────

async function collectTasks(z, now) {
  const where = {
    status: { notIn: ['Done', 'done', 'Archived', 'archived'] },
    note: { deletedAt: null },
  };
  const [items, openCount] = await Promise.all([
    prisma.task.findMany({
      where: { ...where, whenDate: { not: null } },
      orderBy: [{ whenDate: 'asc' }],
      take: 200,
      select: { id: true, title: true, status: true, whenDate: true, project: true },
    }),
    prisma.task.count({ where }),
  ]);

  const dated = items.map((task) => {
    const when = task.whenDate ? new Date(task.whenDate) : null;
    const whenDateStr = when ? zonedParts(when, z.timeZone).dateStr : null;
    const overdueDays =
      whenDateStr && whenDateStr < z.dateStr
        ? Math.round(
            (Date.parse(`${z.dateStr}T00:00:00`) - Date.parse(`${whenDateStr}T00:00:00`)) /
              86400000,
          )
        : 0;
    return {
      id: task.id,
      title: task.title || '未命名任务',
      project: task.project || null,
      when: when ? when.toISOString() : null,
      whenDateStr,
      overdue: Boolean(whenDateStr && whenDateStr < z.dateStr),
      dueToday: whenDateStr === z.dateStr,
      overdueDays,
    };
  });

  const focus = dated.filter((task) => task.overdue || task.dueToday);
  return {
    items: focus.slice(0, 20),
    openCount,
    overdueCount: dated.filter((task) => task.overdue).length,
    dueTodayCount: dated.filter((task) => task.dueToday).length,
    checkedAt: now.toISOString(),
  };
}

// ─────────────────────────── 钉钉 ───────────────────────────

async function collectDingTalk(z, now) {
  const identity = await getSettings([
    'identity.openId',
    'identity.name',
    'identity.aliases',
  ]);
  const openId = String(identity['identity.openId'] || '').trim();
  const selfNames = new Set(
    [identity['identity.name'], ...(Array.isArray(identity['identity.aliases']) ? identity['identity.aliases'] : [])]
      .flat()
      .map((name) => String(name || '').replace(/^@/, '').trim())
      .filter(Boolean),
  );

  const { rows } = await dingtalkQuery(
    `SELECT m.conversation_id, m.sender_name, m.sender_open_dingtalk_id,
            m.content, m.created_at, c.title, c.type
       FROM dingtalk_messages m
       JOIN dingtalk_conversations c ON c.id = m.conversation_id
      WHERE m.recalled = false
        AND m.created_at >= LOCALTIMESTAMP - make_interval(hours => $1::int)
      ORDER BY m.created_at DESC
      LIMIT 600`,
    [DINGTALK_WINDOW_HOURS],
  );

  const isSelf = (row) =>
    (openId && String(row.sender_open_dingtalk_id || '') === openId) ||
    (!openId && selfNames.has(String(row.sender_name || '').trim())) ||
    selfNames.has(String(row.sender_name || '').trim());

  const byConversation = new Map();
  for (const row of rows) {
    const id = row.conversation_id;
    if (!byConversation.has(id)) {
      byConversation.set(id, {
        conversationId: id,
        title:
          row.title ||
          (row.type === 'group' ? '群聊' : String(row.sender_name || '').trim() || '私聊'),
        type: row.type,
        messages: [],
      });
    }
    byConversation.get(id).messages.push(row);
  }

  const needsReply = [];
  const activeGroups = [];
  const nowMs = now.getTime();

  for (const conversation of byConversation.values()) {
    const messages = conversation.messages; // 已是时间倒序
    const lastOwnIndex = messages.findIndex((row) => isSelf(row));
    const pendingRows = lastOwnIndex === -1 ? messages : messages.slice(0, lastOwnIndex);
    const latest = pendingRows[0];
    if (!latest) continue;

    const at = latest.created_at instanceof Date ? latest.created_at.getTime() : Number(latest.created_at);
    const ageHours = Number.isFinite(at) ? Math.max(0, (nowMs - at) / 3600000) : 99;
    if (ageHours > 24) continue;

    const content = String(latest.content || '');
    if (!content.trim() || /^\[(图片|文件|视频|语音|音频|声音|名片|链接|附件)[^\]]*\]/.test(content)) {
      continue;
    }

    const mention = mentionsSelf(content, selfNames);
    const question = isQuestion(content);
    const isDirect = conversation.type !== 'group';

    // 「好 / 收到 / 谢谢」这类回执不是需要处理的事；被 @ 时仍然保留。
    if (!mention && isAcknowledgement(content)) continue;

    if (mention || question || isDirect) {
      needsReply.push({
        conversationId: conversation.conversationId,
        title: conversation.title,
        sender: latest.sender_name || null,
        excerpt: content.replace(/\s+/g, ' ').trim().slice(0, 120),
        at: Number.isFinite(at) ? new Date(at).toISOString() : null,
        ageHours: Math.round(ageHours * 10) / 10,
        mention,
        question,
        isDirect,
      });
    } else if (messages.length >= 3 && ageHours <= 6) {
      activeGroups.push({
        conversationId: conversation.conversationId,
        title: conversation.title,
        count: messages.length,
        lastAt: Number.isFinite(at) ? new Date(at).toISOString() : null,
      });
    }
  }

  // 先看是不是直接 @我，再按「等得最久」排 —— 被点名的消息优先于普通提问。
  needsReply.sort(
    (a, b) =>
      Number(b.mention) - Number(a.mention) || b.ageHours - a.ageHours,
  );

  return {
    needsReply: needsReply.slice(0, 8),
    activeGroups: activeGroups.slice(0, 5),
    mentionCount: needsReply.filter((item) => item.mention).length,
    questionCount: needsReply.filter((item) => item.question).length,
    scanned: rows.length,
    collectedAt: z.hm,
  };
}

const ACK_RE =
  /^(好的|好滴|好的呢|嗯+|哦+|ok|okay|收到|收到了|谢谢|谢了|多谢|辛苦了|👍+|🙏+|哈+|早|早安|晚安)[!！。.\s]*$/i;

function isAcknowledgement(content) {
  const text = String(content || '').trim();
  if (!text) return true;
  if (text.length > 12) return false;
  return ACK_RE.test(text);
}

function mentionsSelf(content, selfNames) {  const names = [...selfNames];
  if (names.length === 0) return false;
  for (const name of names) {
    if (!name) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`@\\s*${escaped}`).test(content)) return true;
  }
  return false;
}

// ─────────────────────────── 邮件 ───────────────────────────

async function collectMail() {
  const { rows } = await mailQuery(
    `SELECT from_name, from_email, subject, date
       FROM mail_messages
      WHERE folder = 'INBOX' AND unread = true
      ORDER BY date DESC NULLS LAST
      LIMIT 5`,
  );
  const { rows: counts } = await mailQuery(
    `SELECT count(*)::int AS unread FROM mail_messages
      WHERE folder = 'INBOX' AND unread = true`,
  );
  return {
    unread: Number(counts[0]?.unread || 0),
    items: rows.map((row) => ({
      from: row.from_name || row.from_email || null,
      subject: row.subject || '(无主题)',
      date: row.date instanceof Date ? row.date.toISOString() : row.date || null,
    })),
  };
}

// ─────────────────────────── 承诺 ───────────────────────────

async function collectPromises(now, z) {
  const until = new Date(now.getTime() + 24 * 3600000);
  const entries = await prisma.promiseEntry.findMany({
    where: { status: 'open', maker: 'self', dueAt: { lte: until } },
    orderBy: { dueAt: 'asc' },
    take: 10,
    select: { id: true, task: true, quote: true, counterparty: true, dueAt: true, maker: true },
  });
  const due = entries.map((entry) => {
    const dueAt = entry.dueAt ? new Date(entry.dueAt) : null;
    const overdue = dueAt ? dueAt.getTime() < now.getTime() : false;
    const dueDateStr = dueAt ? zonedParts(dueAt, z.timeZone).dateStr : null;
    return {
      id: entry.id,
      task: entry.task || entry.quote || '',
      counterparty: entry.counterparty || null,
      maker: entry.maker,
      dueAt: dueAt ? dueAt.toISOString() : null,
      overdue,
      dueLabel: dueAt
        ? overdue
          ? `已逾期 ${Math.max(1, Math.ceil((now.getTime() - dueAt.getTime()) / 86400000))} 天`
          : dueDateStr === z.dateStr
            ? '今天到期'
            : '明天到期'
        : null,
    };
  });
  return {
    due,
    overdueCount: due.filter((item) => item.overdue).length,
  };
}

// ─────────────────────────── 预算 ───────────────────────────

async function collectBudget() {
  const base = process.env.WORKDASH_INTERNAL_URL || 'http://127.0.0.1:3001';
  const response = await fetch(`${base}/api/usage`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(BUDGET_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`usage ${response.status}`);
  const payload = await response.json();
  const limits = Array.isArray(payload?.data?.limits) ? payload.data.limits : [];
  const pick = (name) => {
    const entry = limits.find((limit) => limit?.name === name);
    if (!entry) return null;
    return { used: Number(entry.used || 0), limit: Number(entry.limit || 0) };
  };
  return { daily: pick('budget_daily_rmb'), monthly: pick('budget_monthly_rmb') };
}

// ─────────────────────────── 监控 ───────────────────────────

async function collectMonitor() {
  const snapshot = await getMonitorSnapshot();
  if (!snapshot) throw new Error('no snapshot');
  const cpuPct = Math.round(Number(snapshot.cpu?.usagePct || 0));
  const memTotal = Number(snapshot.mem?.totalBytes || 0);
  const memUsed = Number(snapshot.mem?.usedBytes || 0);
  const memPct = memTotal ? Math.round((memUsed / memTotal) * 100) : 0;
  const disk = Array.isArray(snapshot.disks) ? snapshot.disks[0] : null;
  const diskPct = Math.round(Number(disk?.usedPct || 0));

  const warns = [];
  if (cpuPct >= 90) {
    warns.push({ key: 'cpu', title: `CPU 占用 ${cpuPct}%`, detail: '持续偏高会影响其它服务' });
  }
  if (memPct >= 92) {
    warns.push({ key: 'mem', title: `内存占用 ${memPct}%`, detail: '注意容器内存上限' });
  }
  if (diskPct >= 92) {
    warns.push({ key: 'disk', title: `磁盘占用 ${diskPct}%`, detail: '根分区快满了' });
  }

  return {
    cpuPct,
    memPct,
    diskPct,
    uptimeHours: Math.round(Number(snapshot.uptimeSec || 0) / 3600),
    warns,
  };
}

// ─────────────────────────── GitLab ───────────────────────────

async function collectGitlab() {
  const [counts, pipelines] = await Promise.all([
    summaryCounts(),
    listProjectPipelineSummary(),
  ]);
  return {
    failed: Number(counts?.pipelineFailed || 0),
    todos: Number(counts?.todos || 0),
    pipelines: pipelines instanceof Map ? pipelines.size : 0,
  };
}
