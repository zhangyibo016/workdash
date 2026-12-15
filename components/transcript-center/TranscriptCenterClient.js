'use client';

import { useState } from 'react';
import useSWR from 'swr';
import {
  AlertTriangle,
  CalendarDays,
  CalendarOff,
  Clock3,
  FileText,
  RefreshCw,
  TimerReset,
} from 'lucide-react';
import { fetchJson } from '@/lib/fetcher';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/Dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/Toast';
import { cn } from '@/lib/utils';

const STATUS = {
  assigned: {
    label: '待提交',
    badge: 'bg-[#f5a623]/15 text-[#a06400] dark:text-[#ffb27a]',
    dot: '#f5a623',
  },
  submitted: {
    label: '已提交',
    badge: 'bg-[var(--accent-muted)] text-[var(--accent)]',
    dot: 'var(--accent)',
  },
  declined: {
    label: '已拒绝',
    badge: 'bg-[#d9534f]/10 text-[#b23b36] dark:text-[#ff9b96]',
    dot: '#d9534f',
  },
  expired: {
    label: '已过期',
    badge: 'bg-[var(--bg-tertiary)] text-[var(--text-tertiary)]',
    dot: '#9aa3ad',
  },
};

function fmtDate(iso) {
  if (!iso) return '—';
  return iso.slice(5, 10).replace('-', '/');
}

function StatusBadge({ status }) {
  const conf = STATUS[status] || STATUS.assigned;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium',
        conf.badge,
      )}
    >
      <span
        className="h-1.5 w-1.5 rounded-full"
        style={{ background: conf.dot }}
      />
      {conf.label}
    </span>
  );
}

function LatestTaskCard({ task }) {
  if (!task) {
    return (
      <section className="material-card rounded-xl border border-[rgba(0,0,0,0.06)] p-6">
        <div className="text-sm text-[var(--text-tertiary)]">
          暂无任务。平台排课后会在这里显示最近一次任务。
        </div>
      </section>
    );
  }

  return (
    <section className="material-card rounded-xl border border-[rgba(0,0,0,0.06)] p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-xs font-medium tracking-wide text-[var(--text-tertiary)]">
            <CalendarDays size={14} />
            最近一次任务
          </div>
          <h2 className="mt-2 text-2xl font-semibold tracking-tight">
            {task.course_name}
          </h2>
          <div className="mt-1 font-mono text-sm text-[var(--text-secondary)]">
            {fmtDate(task.starts_date)} {task.weekday_label}{' '}
            {task.starts_hm}–{task.ends_hm}
            {task.is_audit ? ' · 抽查' : ''}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge status={task.status} />
          <span className="rounded bg-[var(--bg-tertiary)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-tertiary)]">
            #{task.id}
          </span>
        </div>
      </div>

      <div className="mt-5 grid gap-3 border-t border-[var(--border)] pt-4 sm:grid-cols-3">
        <div>
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-tertiary)]">
            <Clock3 size={13} />
            上课时间
          </div>
          <div className="mt-1 font-mono text-sm">
            {fmtDate(task.starts_date)} {task.starts_hm}–{task.ends_hm}
          </div>
        </div>
        <div>
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-tertiary)]">
            <TimerReset size={13} />
            含时提交
          </div>
          <div className="mt-1 font-mono text-sm">
            {fmtDate(task.late_date)} {task.late_hm}
          </div>
        </div>
        <div>
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-tertiary)]">
            <AlertTriangle size={13} />
            最终截止
          </div>
          <div className="mt-1 font-mono text-sm">
            {fmtDate(task.deadline_date)} {task.deadline_hm}
          </div>
        </div>
      </div>
    </section>
  );
}

function TaskRow({ task, onDecline }) {
  return (
    <div className="grid gap-2 py-3.5 sm:grid-cols-[92px_1fr_auto] sm:items-start">
      <div className="pt-0.5">
        <StatusBadge status={task.status} />
      </div>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium">
            {task.course_name}
          </span>
          {task.is_audit ? (
            <span className="rounded bg-[#f5a623]/15 px-1.5 py-0.5 text-[10px] text-[#a06400] dark:text-[#ffb27a]">
              抽查
            </span>
          ) : null}
          <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
            #{task.id}
          </span>
        </div>
        <div className="mt-1 font-mono text-xs text-[var(--text-tertiary)]">
          {fmtDate(task.starts_date)} {task.weekday_label} {task.starts_hm}–
          {task.ends_hm}
        </div>
      </div>
      <div className="text-left sm:text-right">
        <div className="font-mono text-xs text-[var(--text-secondary)]">
          截止 {fmtDate(task.deadline_date)} {task.deadline_hm}
        </div>
        <div className="mt-0.5 text-[10px] text-[var(--text-tertiary)]">
          {task.can_decline ? (
            <Button
              variant="outline"
              size="sm"
              className="mt-1 h-7 px-2 text-[11px]"
              onClick={() => onDecline(task)}
            >
              <CalendarOff size={12} />
              请假
            </Button>
          ) : (
            '不可请假'
          )}
        </div>
      </div>
    </div>
  );
}

function RecentDaysSection({ days }) {
  if (!Array.isArray(days) || days.length === 0) return null;

  return (
    <section className="material-card rounded-xl border border-[rgba(0,0,0,0.06)] p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border)] pb-2">
        <h2 className="text-sm font-semibold">近两天课程</h2>
        <span className="text-xs text-[var(--text-tertiary)]">
          与云谷课程表同色；灰色 = 还没拉到纪要
        </span>
      </div>

      <div className="grid gap-5 pt-4 md:grid-cols-2">
        {days.map((day) => (
          <div key={day.date} className="min-w-0">
            <div className="flex items-baseline gap-2">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                {day.label}
              </span>
              <span className="font-mono text-[11px] text-[var(--text-tertiary)]">
                {day.date} {day.weekday_label}
              </span>
            </div>

            <div className="mt-2 grid gap-1.5">
              {day.entries.length === 0 ? (
                <div className="rounded-lg bg-[var(--bg-tertiary)] px-3 py-2.5 text-xs text-[var(--text-tertiary)]">
                  当天没有课程
                </div>
              ) : (
                day.entries.map((entry, index) => (
                  <div
                    key={`${day.date}-${entry.start}-${index}`}
                    className={cn(
                      'flex items-center gap-3 rounded-lg px-3 py-2.5',
                      entry.has_transcript
                        ? 'subject-chip'
                        : 'bg-[var(--bg-tertiary)] text-[var(--text-tertiary)]',
                    )}
                    style={
                      entry.has_transcript
                        ? { '--subject-color': entry.color }
                        : undefined
                    }
                  >
                    <span className="w-[86px] shrink-0 font-mono text-[11px] opacity-80">
                      {entry.start}–{entry.end}
                    </span>
                    {entry.has_transcript ? (
                      <span
                        className="subject-dot h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ '--subject-color': entry.color }}
                      />
                    ) : null}
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                      {entry.course_name}
                    </span>
                    {entry.location ? (
                      <span className="hidden shrink-0 text-[11px] opacity-70 sm:block">
                        {entry.location}
                      </span>
                    ) : null}
                    {entry.has_transcript ? (
                      <FileText
                        size={14}
                        className="shrink-0 opacity-90"
                        aria-label="纪要已拉取"
                      />
                    ) : null}
                  </div>
                ))
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export default function TranscriptCenterClient() {
  const { data, error, isLoading, mutate, isValidating } = useSWR(
    '/api/transcript-center',
    fetchJson,
    { refreshInterval: 60_000, revalidateOnFocus: true },
  );

  const errorText = error?.message || data?.error;
  const tasks = data?.tasks || [];
  const latestTask = data?.latestTask;
  const recentDays = data?.recentDays || [];

  const toast = useToast();
  const [declineTask, setDeclineTask] = useState(null);
  const [declining, setDeclining] = useState(false);

  async function handleDecline() {
    if (!declineTask) return;
    setDeclining(true);
    try {
      const result = await fetchJson(
        `/api/transcript-center/${declineTask.id}/decline`,
        { method: 'POST' },
      );
      const when = `${declineTask.course_name} · ${declineTask.starts_date} ${declineTask.weekday_label} ${declineTask.starts_hm}`;
      setDeclineTask(null);
      await mutate();
      if (result?.leave_pending) {
        toast({
          title: '请假已提交，等待老师批准',
          description: when,
          duration: 6000,
        });
      } else {
        toast.success({ title: '已请假', description: when });
      }
    } catch (declineError) {
      toast.error({
        title: '请假失败',
        description: declineError?.message || '请稍后再试',
      });
    } finally {
      setDeclining(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="page-header flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1>纪要中心</h1>
          <p className="subtitle">
            最近任务与完整任务列表 ·{' '}
            {data?.transcriptsEnabled
              ? 'Class Summary 自动归档'
              : 'Class Summary 拉取与访问已暂停'}
            {data?.term ? ` · ${data.term}` : ''}
            {data?.week ? ` · ${data.week} 起那周` : ''}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {data?.me ? (
            <span className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text-secondary)]">
              信用分{' '}
              <span className="font-mono text-[var(--text-primary)]">
                {data.me.creditScore ?? '—'}
              </span>
            </span>
          ) : null}
          {data?.generatedAt ? (
            <span className="font-mono text-xs text-[var(--text-tertiary)]">
              同步于 {new Date(data.generatedAt).toLocaleTimeString('zh-CN')}
            </span>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            onClick={() => mutate()}
            disabled={isValidating}
          >
            <RefreshCw size={14} className={isValidating ? 'animate-spin' : ''} />
            刷新
          </Button>
        </div>
      </div>

      {errorText ? (
        <div className="flex items-start gap-3 rounded-xl border border-[#d9534f]/30 bg-[#d9534f]/5 p-4 text-sm">
          <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[#d9534f]" />
          <div>
            <div className="font-medium">无法连接 recording-share</div>
            <div className="mt-1 font-mono text-xs text-[var(--text-secondary)]">
              {errorText}
            </div>
            <div className="mt-1 text-xs text-[var(--text-tertiary)]">
              检查 .env 里的 RECORDING_SHARE_BASE_URL 与 RECORDING_SHARE_TOKEN，
              以及本机是否能访问校内网。
            </div>
          </div>
        </div>
      ) : null}

      {data?.me && data.me.canDownload === false ? (
        <div className="flex items-start gap-3 rounded-xl border border-[#d9534f]/30 bg-[#d9534f]/5 p-4 text-sm">
          <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[#d9534f]" />
          <div>
            <div className="font-medium">当前信用分不能下载纪要</div>
            <div className="mt-1 text-xs text-[var(--text-tertiary)]">
              信用分 {data.me.creditScore ?? '—'}，达到 20 分才能下载；仍可能被派任务。
            </div>
          </div>
        </div>
      ) : null}

      {isLoading ? (
        <>
          <Skeleton className="h-[190px] rounded-xl" />
          <Skeleton className="h-[320px] rounded-xl" />
        </>
      ) : (
        <>
          <LatestTaskCard task={latestTask} />

          <section className="material-card rounded-xl border border-[rgba(0,0,0,0.06)] p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border)] pb-2">
              <h2 className="text-sm font-semibold">完整任务列表</h2>
              <span className="text-xs text-[var(--text-tertiary)]">
                共 {tasks.length} 个 · 按上课时间正序
              </span>
            </div>
            <div className="divide-y divide-[var(--border)]">
              {tasks.length === 0 ? (
                <div className="py-10 text-center text-sm text-[var(--text-tertiary)]">
                  还没有任务
                </div>
              ) : (
                tasks.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    onDecline={setDeclineTask}
                  />
                ))
              )}
            </div>
          </section>

          <RecentDaysSection days={recentDays} />
        </>
      )}

      <Dialog
        open={Boolean(declineTask)}
        onClose={() => {
          if (!declining) setDeclineTask(null);
        }}
        dismissible={!declining}
        title="确认请假？"
        description={
          declineTask
            ? `${declineTask.course_name} · ${declineTask.starts_date} ${declineTask.weekday_label} ${declineTask.starts_hm}–${declineTask.ends_hm}`
            : ''
        }
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setDeclineTask(null)}
              disabled={declining}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={handleDecline}
              disabled={declining}
            >
              {declining ? '提交中…' : '确认请假'}
            </Button>
          </>
        }
      >
        <p className="text-sm leading-relaxed text-[var(--text-secondary)]">
          请假后这节课会交给其他同学。本周前两次请假直接通过；从第三次起需要等老师批准。
        </p>
      </Dialog>
    </div>
  );
}