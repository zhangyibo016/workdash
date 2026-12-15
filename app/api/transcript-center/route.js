import { NextResponse } from 'next/server';
import { rsFetch, recordingShareConfig } from '@/lib/recordingShare';
import { transcriptsEnabled } from '@/lib/recordingShareTranscriptAccess';
import { recentCourseDays } from '@/lib/recordingShareRecent';
import { pickLatestOpenTask } from '@/lib/recordingShareMatch';

export const dynamic = 'force-dynamic';

const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;
const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const TASK_STATUSES = ['assigned', 'submitted', 'declined', 'expired'];

function bj(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + BJ_OFFSET_MS);
}

function bjDayKey(iso) {
  const d = bj(iso);
  return d ? d.toISOString().slice(0, 10) : null;
}

function bjHm(iso) {
  const d = bj(iso);
  return d ? d.toISOString().slice(11, 16) : null;
}

function bjWeekday(iso) {
  const d = bj(iso);
  if (!d) return null;
  return (d.getUTCDay() + 6) % 7; // 周一 = 0
}

function taskView(t) {
  const weekday = bjWeekday(t.starts_at);
  return {
    id: t.id,
    status: t.status || 'assigned',
    is_audit: Boolean(t.is_audit),
    course_name: t.course_name || t.course_code || '未命名课程',
    course_code: t.course_code || '',
    section_code: t.section_code || '',
    starts_at: t.starts_at || null,
    starts_date: bjDayKey(t.starts_at),
    starts_hm: bjHm(t.starts_at),
    ends_hm: bjHm(t.ends_at),
    weekday,
    weekday_label: weekday == null ? '' : WEEKDAY_LABELS[weekday],
    late_at: t.late_at || null,
    late_date: bjDayKey(t.late_at),
    late_hm: bjHm(t.late_at),
    deadline_at: t.deadline_at || null,
    deadline_date: bjDayKey(t.deadline_at),
    deadline_hm: bjHm(t.deadline_at),
    can_decline: Boolean(t.can_decline),
  };
}

export async function GET() {
  const cfg = recordingShareConfig();
  if (!cfg.configured) {
    return NextResponse.json(
      { error: 'RECORDING_SHARE_TOKEN 未配置', configured: false },
      { status: 503 },
    );
  }

  try {
    const [schedule, tasks, me, recentDays] = await Promise.all([
      rsFetch('/me/schedule'),
      rsFetch('/tasks'),
      rsFetch('/me'),
      // 近两天列表要查本地 vault 和 /transcripts；失败时返回空数组，
      // 不能因为课程条拉不到就把整页拖垮。
      recentCourseDays().catch((error) => {
        console.warn('[transcript-center] recentCourseDays failed', error);
        return [];
      }),
    ]);

    const taskList = Array.isArray(tasks) ? tasks : [];
    const statusCounts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
    for (const t of taskList) {
      if (t.status in statusCounts) statusCounts[t.status] += 1;
    }

    const now = Date.now();
    const todayKey = bjDayKey(new Date(now).toISOString());
    const tasksView = taskList
      .map(taskView)
      .sort(
        (a, b) =>
          new Date(a.starts_at || 0).getTime() -
          new Date(b.starts_at || 0).getTime() ||
          a.id - b.id,
      );

    // 「最近一次任务」只展示还没交的任务：已提交/已请假/已过期的仍留在
    // 下面完整列表，但不能占据主卡片，否则会盖住真正待处理的那一节。
    const upcoming = tasksView
      .filter(
        (t) =>
          t.status === 'assigned' &&
          t.starts_at &&
          new Date(t.starts_at).getTime() >= now,
      )
      .sort(
        (a, b) =>
          new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime(),
      );
    const latestTask = pickLatestOpenTask(tasksView, { now, todayKey });

    return NextResponse.json({
      configured: true,
      transcriptsEnabled: transcriptsEnabled(),
      baseUrl: cfg.baseUrl,
      term: schedule?.term || '',
      week: schedule?.week || '',
      generatedAt: new Date().toISOString(),
      me: {
        id: me?.id ?? null,
        username: me?.username || '',
        creditScore: me?.credit_score ?? null,
        canDownload: me?.can_download !== false,
      },
      summary: {
        tasks: taskList.length,
        assigned: statusCounts.assigned,
        submitted: statusCounts.submitted,
        declined: statusCounts.declined,
        expired: statusCounts.expired,
        upcoming: upcoming.length,
      },
      latestTask,
      tasks: tasksView,
      recentDays,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || '拉取 recording-share 失败', configured: true },
      { status: 502 },
    );
  }
}