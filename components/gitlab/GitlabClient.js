'use client';

import { useCallback, useMemo, useState } from 'react';
import useSWR from 'swr';
import {
  AlertTriangle,
  Ban,
  Bell,
  CheckCircle2,
  CircleDot,
  Clock,
  ExternalLink,
  GitBranch,
  GitMerge,
  GitPullRequest,
  ListTodo,
  Loader2,
  PlayCircle,
  RefreshCw,
  Rocket,
  RotateCw,
  Search,
  XCircle,
} from 'lucide-react';
import { fetchJson } from '@/lib/fetcher';
import { cn } from '@/lib/utils';

const SUMMARY_KEY = '/api/gitlab/summary';

const TABS = [
  { key: 'overview', label: '概览' },
  { key: 'merge-requests', label: '合并请求' },
  { key: 'issues', label: '问题' },
  { key: 'todos', label: '待办' },
  { key: 'pipelines', label: '流水线' },
  { key: 'projects', label: '仓库' },
  { key: 'events', label: '动态' },
];

const MR_ROLE_FILTERS = [
  { value: '', label: '全部相关' },
  { value: 'reviewer', label: '待我评审' },
  { value: 'assignee', label: '分配给我' },
  { value: 'author', label: '我创建的' },
];

const PIPELINE_TONE = {
  success: 'text-[var(--success)]',
  failed: 'text-[var(--error-strong)]',
  canceled: 'text-[var(--text-tertiary)]',
  running: 'text-[var(--accent)]',
  pending: 'text-[var(--warning)]',
  created: 'text-[var(--text-tertiary)]',
  skipped: 'text-[var(--text-tertiary)]',
  manual: 'text-[var(--text-tertiary)]',
};

const ACTION_LABELS = {
  assigned: '指派给你',
  mentioned: '提到了你',
  directly_addressed: '@了你',
  review_requested: '请求你评审',
  approval_required: '等待你批准',
  unmergeable: '无法自动合并',
  build_failed: '构建失败',
  marked: '标记',
  todo: '待办',
  opened: '新建',
  closed: '关闭',
  merged: '合并',
  approved: '批准',
  commented: '评论',
  pushed_to: '推送到',
  pushed_new: '新建分支',
  pushed: '推送',
  pipeline: '流水线',
  updated: '更新',
};

function timeAgo(value) {
  if (!value) return '';
  const then = new Date(value).getTime();
  if (!Number.isFinite(then)) return '';
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 60) return '刚刚';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(value).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

function StatusIcon({ status, size = 14 }) {
  const tone = PIPELINE_TONE[status] || 'text-[var(--text-tertiary)]';
  if (status === 'success') return <CheckCircle2 size={size} className={tone} />;
  if (status === 'failed') return <XCircle size={size} className={tone} />;
  if (status === 'canceled') return <Ban size={size} className={tone} />;
  if (status === 'running') return <Loader2 size={size} className={cn(tone, 'animate-spin')} />;
  if (status === 'pending' || status === 'created') return <Clock size={size} className={tone} />;
  return <CircleDot size={size} className={tone} />;
}

function ProjectChip({ project }) {
  if (!project?.path) return null;
  return (
    <a
      href={project.webUrl || '#'}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => event.stopPropagation()}
      className="shrink-0 truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-label-sm text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
      title={project.path}
    >
      {project.path}
    </a>
  );
}

function LabelChips({ labels }) {
  if (!labels?.length) return null;
  return (
    <span className="flex shrink-0 flex-wrap items-center gap-1">
      {labels.slice(0, 4).map((label) => (
        <span
          key={label}
          className="rounded-full border border-[var(--border)] px-1.5 py-0.5 text-label-sm text-[var(--text-tertiary)]"
        >
          {label}
        </span>
      ))}
    </span>
  );
}

function Card({ title, icon: Icon, action, children, className }) {
  return (
    <section className={cn('overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--surface-card)]', className)}>
      {title && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-container-low)] px-4 py-2.5">
          <span className="flex items-center gap-2 text-label-md font-semibold tracking-wide text-[var(--text-secondary)]">
            {Icon && <Icon size={14} />}
            {title}
          </span>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

function Row({ children, className }) {
  return (
    <li className={cn('flex items-center gap-3 px-4 py-3 transition-colors hover:bg-[var(--bg-hover)]', className)}>
      {children}
    </li>
  );
}

function Empty({ children }) {
  return (
    <p className="px-4 py-8 text-center text-body-md text-[var(--text-tertiary)]">{children}</p>
  );
}

function Stat({ value, label, tone = 'default' }) {
  const tones = {
    default: 'text-[var(--text-primary)]',
    accent: 'text-[var(--accent)]',
    warn: 'text-amber-400',
    danger: 'text-[var(--error-strong)]',
  };
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-3">
      <div className={cn('text-headline-md font-bold tabular-nums', tones[tone])}>{value ?? '—'}</div>
      <div className="mt-0.5 text-label-md text-[var(--text-tertiary)]">{label}</div>
    </div>
  );
}

function MrRow({ mr, actions }) {
  return (
    <Row>
      <GitMerge size={15} className="shrink-0 text-[var(--accent)]" />
      <a
        href={mr.webUrl}
        target="_blank"
        rel="noreferrer"
        className="min-w-0 flex-1 truncate text-body-md text-[var(--text-primary)] hover:underline"
        title={mr.title}
      >
        {mr.draft && <span className="mr-1 text-[var(--text-tertiary)]">[Draft]</span>}
        {mr.title}
        <span className="ml-1.5 text-label-sm text-[var(--text-tertiary)]">!{mr.iid}</span>
      </a>
      <ProjectChip project={mr.project} />
      <LabelChips labels={mr.labels} />
      <span className="hidden shrink-0 gap-1 sm:flex">
        {mr.roles.reviewer && (
          <span className="rounded bg-[var(--accent-muted)] px-1.5 py-0.5 text-label-sm text-[var(--accent)]">待评审</span>
        )}
        {mr.roles.assignee && (
          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-label-sm text-[var(--text-secondary)]">指派</span>
        )}
      </span>
      <span className="hidden shrink-0 text-label-sm text-[var(--text-tertiary)] md:inline">
        {mr.author.name || mr.author.username}
      </span>
      <span className="w-16 shrink-0 text-right text-label-sm tabular-nums text-[var(--text-tertiary)]">
        {timeAgo(mr.updatedAt)}
      </span>
      {actions}
    </Row>
  );
}

function IssueRow({ issue }) {
  return (
    <Row>
      <CircleDot size={15} className="shrink-0 text-[var(--success)]" />
      <a
        href={issue.webUrl}
        target="_blank"
        rel="noreferrer"
        className="min-w-0 flex-1 truncate text-body-md text-[var(--text-primary)] hover:underline"
        title={issue.title}
      >
        {issue.title}
        <span className="ml-1.5 text-label-sm text-[var(--text-tertiary)]">#{issue.iid}</span>
      </a>
      <ProjectChip project={issue.project} />
      <LabelChips labels={issue.labels} />
      {issue.dueDate && (
        <span className="hidden shrink-0 text-label-sm tabular-nums text-[var(--text-tertiary)] sm:inline">
          截止 {issue.dueDate.slice(5)}
        </span>
      )}
      <span className="w-16 shrink-0 text-right text-label-sm tabular-nums text-[var(--text-tertiary)]">
        {timeAgo(issue.updatedAt)}
      </span>
    </Row>
  );
}

function TodoRow({ todo }) {
  return (
    <Row className={todo.readAt ? 'opacity-70' : ''}>
      <ListTodo size={15} className="shrink-0 text-[var(--warning)]" />
      <a
        href={todo.targetUrl || '#'}
        target="_blank"
        rel="noreferrer"
        className="min-w-0 flex-1 truncate text-body-md text-[var(--text-primary)] hover:underline"
        title={todo.title || ''}
      >
        {todo.title || todo.targetType || '待办'}
      </a>
      <ProjectChip project={todo.project} />
      <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-label-sm text-[var(--text-secondary)]">
        {ACTION_LABELS[todo.actionName] || todo.actionName}
      </span>
      {todo.state === 'done' && (
        <span className="shrink-0 text-label-sm text-[var(--success)]">已完成</span>
      )}
      <span className="hidden shrink-0 text-label-sm text-[var(--text-tertiary)] md:inline">
        {todo.author.name || todo.author.username}
      </span>
      <span className="w-16 shrink-0 text-right text-label-sm tabular-nums text-[var(--text-tertiary)]">
        {timeAgo(todo.createdAt)}
      </span>
    </Row>
  );
}

function PipelineRow({ pipeline, onAction, busy, actionsAllowed }) {
  return (
    <Row>
      <StatusIcon status={pipeline.status} size={15} />
      <span className="min-w-0 flex-1 truncate text-body-md text-[var(--text-primary)]">
        <a href={pipeline.webUrl} target="_blank" rel="noreferrer" className="hover:underline" title={pipeline.ref}>
          {pipeline.ref}
        </a>
        <span className="ml-2 text-label-sm text-[var(--text-tertiary)]">
          {pipeline.sha} · {pipeline.source}
        </span>
      </span>
      <ProjectChip project={pipeline.project} />
      <span className={cn('shrink-0 text-label-md', PIPELINE_TONE[pipeline.status] || '')}>{pipeline.status}</span>
      <span className="hidden w-14 shrink-0 text-right text-label-sm tabular-nums text-[var(--text-tertiary)] sm:inline">
        {pipeline.duration ? `${Math.round(pipeline.duration / 60)}m` : ''}
      </span>
      <span className="w-16 shrink-0 text-right text-label-sm tabular-nums text-[var(--text-tertiary)]">
        {timeAgo(pipeline.createdAt)}
      </span>
      {actionsAllowed && (
        <span className="flex shrink-0 gap-1">
          {['failed', 'canceled'].includes(pipeline.status) && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onAction('retry', pipeline)}
              title="重试"
              className="rounded border border-[var(--border)] p-1 text-[var(--text-tertiary)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RotateCw size={13} />
            </button>
          )}
          {['running', 'pending'].includes(pipeline.status) && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onAction('cancel', pipeline)}
              title="取消"
              className="rounded border border-[var(--border)] p-1 text-[var(--text-tertiary)] hover:text-[var(--error-strong)] disabled:opacity-50"
            >
              <Ban size={13} />
            </button>
          )}
        </span>
      )}
    </Row>
  );
}

function EventRow({ event }) {
  return (
    <Row className={event.readAt ? 'opacity-70' : ''}>
      {!event.readAt && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />}
      <span className="min-w-0 flex-1 text-body-md text-[var(--text-secondary)]">
        <span className="text-[var(--text-primary)]">
          {event.author.name || event.author.username || 'GitLab'}
        </span>{' '}
        <span>{ACTION_LABELS[event.actionName] || event.actionName}</span>{' '}
        {event.webUrl ? (
          <a href={event.webUrl} target="_blank" rel="noreferrer" className="text-[var(--text-primary)] hover:underline">
            {event.title || event.targetType}
          </a>
        ) : (
          <span>{event.title || event.targetType}</span>
        )}
        {event.noteBody && (
          <span className="mt-0.5 block truncate text-label-sm text-[var(--text-tertiary)]" title={event.noteBody}>
            {event.noteBody}
          </span>
        )}
      </span>
      <ProjectChip project={event.project} />
      <span className="w-16 shrink-0 text-right text-label-sm tabular-nums text-[var(--text-tertiary)]">
        {timeAgo(event.createdAt)}
      </span>
    </Row>
  );
}

function useList(path) {
  const { data, error, isLoading, mutate } = useSWR(path, fetchJson, {
    revalidateOnFocus: false,
  });
  return { data, error, isLoading, mutate };
}

export default function GitlabClient() {
  const [tab, setTab] = useState('overview');
  const [mrRole, setMrRole] = useState('reviewer');
  const [issueRole, setIssueRole] = useState('assignee');
  const [todoState, setTodoState] = useState('pending');
  const [pipelineStatus, setPipelineStatus] = useState('');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  const { data: summary, isLoading: summaryLoading, mutate: mutateSummary } = useSWR(
    SUMMARY_KEY,
    fetchJson,
    { refreshInterval: 60_000, revalidateOnFocus: false },
  );

  const configured = summary?.configured !== false;

  const search = q ? `&q=${encodeURIComponent(q)}` : '';
  const mrKey = configured && tab === 'merge-requests'
    ? `/api/gitlab/merge-requests?state=opened&role=${mrRole}${search}`
    : null;
  const reviewKey = configured && tab === 'overview'
    ? '/api/gitlab/merge-requests?state=opened&role=reviewer&limit=8'
    : null;
  const issueKey = configured && tab === 'issues'
    ? `/api/gitlab/issues?state=opened&role=${issueRole}${search}`
    : null;
  const todoKey = configured && tab === 'todos'
    ? `/api/gitlab/todos?state=${todoState}${search}`
    : null;
  const pipelineKey = configured && tab === 'pipelines'
    ? `/api/gitlab/pipelines?${pipelineStatus ? `status=${pipelineStatus}&` : ''}limit=80`
    : null;
  const eventKey = configured && tab === 'events'
    ? `/api/gitlab/events?limit=80`
    : null;

  const mrs = useList(mrKey);
  const reviewMrs = useList(reviewKey);
  const issues = useList(issueKey);
  const todos = useList(todoKey);
  const pipelines = useList(pipelineKey);
  const events = useList(eventKey);

  const triggerSync = useCallback(async () => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await fetchJson('/api/gitlab/sync', { method: 'POST' });
      setMessage(result.skipped ? `跳过：${result.reason}` : `已同步 ${JSON.stringify(result.counts || {})}`);
      await mutateSummary();
      await Promise.all([mrs.mutate(), reviewMrs.mutate(), issues.mutate(), todos.mutate(), pipelines.mutate(), events.mutate()]);
    } catch (error) {
      setMessage(`同步失败：${error.message}`);
    } finally {
      setBusy(false);
    }
  }, [mutateSummary, mrs, reviewMrs, issues, todos, pipelines, events]);

  const pipelineAction = useCallback(async (action, pipeline) => {
    setBusy(true);
    setMessage(null);
    try {
      await fetchJson('/api/gitlab/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, projectId: pipeline.project.id, pipelineId: pipeline.id }),
      });
      setMessage(action === 'retry' ? '已触发重试' : '已请求取消');
      await pipelines.mutate();
    } catch (error) {
      setMessage(`操作失败：${error.message}`);
    } finally {
      setBusy(false);
    }
  }, [pipelines]);

  const markAllRead = useCallback(async () => {
    try {
      await fetchJson('/api/gitlab/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true }),
      });
      await Promise.all([events.mutate(), mutateSummary()]);
    } catch (error) {
      setMessage(`标记失败：${error.message}`);
    }
  }, [events, mutateSummary]);

  const counts = summary?.counts || {};
  const pipelinesFailed = counts.pipelineFailed || 0;
  const actionable = useMemo(
    () => (counts.unread || 0) + (counts.todos || 0) + pipelinesFailed,
    [counts.unread, counts.todos, pipelinesFailed],
  );

  const failedPipelines = useMemo(
    () => (summary?.projectPipelines || []).filter((p) => p.pipeline && ['failed', 'canceled'].includes(p.pipeline.status)),
    [summary],
  );

  if (summaryLoading && !summary) {
    return <p className="p-6 text-body-lg text-[var(--text-secondary)]">加载中…</p>;
  }

  if (!configured) {
    return (
      <div className="space-y-4 p-6">
        <h1 className="text-headline-lg font-bold tracking-tight text-[var(--text-primary)]">GitLab</h1>
        <Card title="尚未接入" icon={GitBranch}>
          <div className="space-y-3 px-4 py-5 text-body-md leading-relaxed text-[var(--text-secondary)]">
            <p>
              还没有配置 GitLab 访问令牌，镜像表为空。在
              <code className="mx-1 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-label-md">
                ~/workdash/.env
              </code>
              里填入下面两行，然后重启 app 容器即可：
            </p>
            <pre className="overflow-x-auto rounded-md bg-[var(--bg-elevated)] px-3 py-2.5 text-label-md text-[var(--text-primary)]">
{`GITLAB_URL=${summary?.url || 'https://gitlab.example.com'}
GITLAB_TOKEN=<个人访问令牌>`}
            </pre>
            <p className="text-label-md text-[var(--text-tertiary)]">
              令牌在 GitLab → 头像 → Edit profile → Access tokens 创建，勾选 <b>api</b> 或 <b>read_api</b> 作用域。
              只做只读看板时 <b>read_api</b> 就够；要让面板能重试/取消流水线，需要 <b>api</b> 并把
              <code className="mx-1 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5">GITLAB_ALLOW_ACTIONS=true</code>
              一并打开。
            </p>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-6" data-page="gitlab">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-headline-lg font-bold tracking-tight text-[var(--text-primary)]">
            <GitBranch size={20} className="text-[var(--accent)]" />
            GitLab
            {actionable > 0 && (
              <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-label-sm font-semibold text-[var(--text-inverse)]">
                {actionable}
              </span>
            )}
          </h1>
          <p className="mt-1 text-label-md text-[var(--text-tertiary)]">
            {summary?.user ? `${summary.user.name || summary.user.username} · ` : ''}
            {summary?.lastSync?.finishedAt
              ? `上次同步 ${timeAgo(summary.lastSync.finishedAt)}`
              : '尚未同步'}
            {summary?.live?.running ? ' · 同步中…' : ''}
            {message ? ` · ${message}` : ''}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <a
            href={summary?.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] px-3 py-1.5 text-label-md text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <ExternalLink size={14} /> 打开 GitLab
          </a>
          <button
            type="button"
            onClick={triggerSync}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-3 py-1.5 text-label-md font-medium text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
          >
            <RefreshCw size={14} className={busy ? 'animate-spin' : ''} />
            {busy ? '同步中' : '刷新'}
          </button>
        </div>
      </header>

      {summary?.lastSync?.errors?.length > 0 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-body-md text-amber-200">
          上次同步有 {summary.lastSync.errors.length} 个步骤失败：
          {summary.lastSync.errors.map((e) => `${e.step}（${e.message}）`).join('；')}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Stat value={counts.todos} label="待办" tone={counts.todos ? 'accent' : 'default'} />
        <Stat value={counts.mergeRequests} label="进行中合并请求" />
        <Stat value={counts.issues} label="进行中问题" />
        <Stat value={pipelinesFailed} label="失败/取消流水线" tone={pipelinesFailed ? 'danger' : 'default'} />
        <Stat value={counts.unread} label="未读动态" tone={counts.unread ? 'warn' : 'default'} />
      </div>

      <nav className="flex gap-1 overflow-x-auto border-b border-[var(--border)]">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => setTab(item.key)}
            className={cn(
              'relative -mb-px shrink-0 border-b-2 px-4 py-2.5 text-body-md font-medium',
              tab === item.key
                ? 'border-[var(--accent)] text-[var(--text-primary)]'
                : 'border-transparent text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]',
            )}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {['merge-requests', 'issues', 'todos'].includes(tab) && (
        <div className="flex flex-wrap items-center gap-2.5">
          <label className="relative">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />
            <input
              value={q}
              onChange={(event) => setQ(event.target.value)}
              placeholder="搜索标题 / 项目 / 作者"
              className="rounded-md border border-[var(--border)] bg-[var(--surface-card)] py-1.5 pl-8 pr-3 text-label-md text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
            />
          </label>
          {tab === 'merge-requests' && (
            <div className="inline-flex overflow-hidden rounded-md border border-[var(--border)]">
              {MR_ROLE_FILTERS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setMrRole(option.value)}
                  className={cn(
                    'border-l border-[var(--border)] px-3 py-1.5 text-label-md first:border-l-0',
                    mrRole === option.value
                      ? 'bg-[var(--accent)] text-[var(--text-inverse)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          )}
          {tab === 'issues' && (
            <div className="inline-flex overflow-hidden rounded-md border border-[var(--border)]">
              {[
                { value: 'assignee', label: '分配给我' },
                { value: 'author', label: '我创建的' },
                { value: '', label: '全部' },
              ].map((option) => (
                <button
                  key={option.value || 'all'}
                  type="button"
                  onClick={() => setIssueRole(option.value)}
                  className={cn(
                    'border-l border-[var(--border)] px-3 py-1.5 text-label-md first:border-l-0',
                    issueRole === option.value
                      ? 'bg-[var(--accent)] text-[var(--text-inverse)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          )}
          {tab === 'todos' && (
            <div className="inline-flex overflow-hidden rounded-md border border-[var(--border)]">
              {[
                { value: 'pending', label: '待处理' },
                { value: 'done', label: '已完成' },
              ].map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setTodoState(option.value)}
                  className={cn(
                    'border-l border-[var(--border)] px-3 py-1.5 text-label-md first:border-l-0',
                    todoState === option.value
                      ? 'bg-[var(--accent)] text-[var(--text-inverse)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'overview' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card
            title="待我评审"
            icon={GitPullRequest}
            action={<span className="text-label-sm text-[var(--text-tertiary)]">{reviewMrs.data?.mergeRequests?.length ?? 0}</span>}
          >
            <ul className="divide-y divide-[var(--border)]">
              {(reviewMrs.data?.mergeRequests || []).map((mr) => <MrRow key={mr.id} mr={mr} />)}
            </ul>
            {!reviewMrs.data?.mergeRequests?.length && <Empty>没有等你评审的合并请求。</Empty>}
          </Card>

          <Card title="失败的流水线" icon={AlertTriangle}>
            {failedPipelines.length === 0 ? (
              <Empty>所有仓库最近一次流水线都正常。</Empty>
            ) : (
              <ul className="divide-y divide-[var(--border)]">
                {failedPipelines.map((project) => (
                  <Row key={project.id}>
                    <StatusIcon status={project.pipeline.status} size={15} />
                    <span className="min-w-0 flex-1 truncate text-body-md text-[var(--text-primary)]">
                      {project.name}
                      <span className="ml-2 text-label-sm text-[var(--text-tertiary)]">{project.pipeline.ref}</span>
                    </span>
                    <a
                      href={project.pipeline.webUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="shrink-0 text-label-md text-[var(--accent)] hover:underline"
                    >
                      查看
                    </a>
                  </Row>
                ))}
              </ul>
            )}
          </Card>

          <Card
            title="最近动态"
            icon={Bell}
            className="lg:col-span-2"
            action={
              counts.unread ? (
                <button type="button" onClick={markAllRead} className="text-label-sm text-[var(--accent)] hover:underline">
                  全部已读
                </button>
              ) : null
            }
          >
            <OverviewEvents />
          </Card>
        </div>
      )}

      {tab === 'merge-requests' && (
        <Card title="合并请求" icon={GitMerge}>
          <ul className="divide-y divide-[var(--border)]">
            {(mrs.data?.mergeRequests || []).map((mr) => <MrRow key={mr.id} mr={mr} />)}
          </ul>
          {!mrs.isLoading && !mrs.data?.mergeRequests?.length && <Empty>没有符合条件的合并请求。</Empty>}
          {mrs.isLoading && <Empty>加载中…</Empty>}
        </Card>
      )}

      {tab === 'issues' && (
        <Card title="问题" icon={CircleDot}>
          <ul className="divide-y divide-[var(--border)]">
            {(issues.data?.issues || []).map((issue) => <IssueRow key={issue.id} issue={issue} />)}
          </ul>
          {!issues.isLoading && !issues.data?.issues?.length && <Empty>没有符合条件的问题。</Empty>}
          {issues.isLoading && <Empty>加载中…</Empty>}
        </Card>
      )}

      {tab === 'todos' && (
        <Card title="待办" icon={ListTodo}>
          <ul className="divide-y divide-[var(--border)]">
            {(todos.data?.todos || []).map((todo) => <TodoRow key={todo.id} todo={todo} />)}
          </ul>
          {!todos.isLoading && !todos.data?.todos?.length && <Empty>没有待办。</Empty>}
          {todos.isLoading && <Empty>加载中…</Empty>}
        </Card>
      )}

      {tab === 'pipelines' && (
        <Card
          title="流水线"
          icon={Rocket}
          action={
            <select
              value={pipelineStatus}
              onChange={(event) => setPipelineStatus(event.target.value)}
              className="rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-2 py-1 text-label-sm text-[var(--text-primary)]"
            >
              <option value="">全部状态</option>
              {['failed', 'running', 'success', 'canceled', 'pending'].map((status) => (
                <option key={status} value={status}>{status}</option>
              ))}
            </select>
          }
        >
          <ul className="divide-y divide-[var(--border)]">
            {(pipelines.data?.pipelines || []).map((pipeline) => (
              <PipelineRow
                key={pipeline.id}
                pipeline={pipeline}
                busy={busy}
                actionsAllowed={summary?.actionsAllowed}
                onAction={pipelineAction}
              />
            ))}
          </ul>
          {!pipelines.isLoading && !pipelines.data?.pipelines?.length && <Empty>没有流水线记录。</Empty>}
          {pipelines.isLoading && <Empty>加载中…</Empty>}
        </Card>
      )}

      {tab === 'projects' && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {(summary?.projectPipelines || []).map((project) => (
            <Card key={project.id} title={project.name} icon={GitBranch}>
              <div className="space-y-2 px-4 py-3">
                <a
                  href={project.webUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="block truncate text-label-md text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                >
                  {project.path}
                </a>
                <div className="flex items-center gap-2 text-label-md">
                  <StatusIcon status={project.pipeline?.status || 'none'} />
                  <span className="text-[var(--text-secondary)]">
                    {project.pipeline
                      ? `${project.pipeline.status} · ${project.pipeline.ref} · ${timeAgo(project.pipeline.createdAt)}`
                      : '暂无流水线记录'}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-label-sm text-[var(--text-tertiary)]">
                  <span>{project.defaultBranch || 'main'}</span>
                  {project.openIssuesCount != null && <span>{project.openIssuesCount} 个进行中问题</span>}
                  <span>{project.visibility}</span>
                </div>
                {project.pipeline?.webUrl && (
                  <a
                    href={project.pipeline.webUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-label-sm text-[var(--accent)] hover:underline"
                  >
                    <PlayCircle size={13} /> 打开流水线
                  </a>
                )}
              </div>
            </Card>
          ))}
          {!summary?.projectPipelines?.length && (
            <Card>
              <Empty>还没有镜像到任何项目，点右上角「刷新」跑一次同步。</Empty>
            </Card>
          )}
        </div>
      )}

      {tab === 'events' && (
        <Card
          title="动态"
          icon={Bell}
          action={
            counts.unread ? (
              <button type="button" onClick={markAllRead} className="text-label-sm text-[var(--accent)] hover:underline">
                全部已读
              </button>
            ) : null
          }
        >
          <ul className="divide-y divide-[var(--border)]">
            {(events.data?.events || []).map((event) => <EventRow key={event.id} event={event} />)}
          </ul>
          {!events.isLoading && !events.data?.events?.length && <Empty>近 7 天没有动态。</Empty>}
          {events.isLoading && <Empty>加载中…</Empty>}
        </Card>
      )}
    </div>
  );
}

/** The overview tab's compact feed (separate key so tab switches don't clash). */
function OverviewEvents() {
  const { data, isLoading } = useSWR('/api/gitlab/events?limit=6', fetchJson, { revalidateOnFocus: false });
  const list = data?.events || [];
  if (isLoading) return <Empty>加载中…</Empty>;
  if (!list.length) return <Empty>近 7 天没有动态。</Empty>;
  return (
    <ul className="divide-y divide-[var(--border)]">
      {list.map((event) => <EventRow key={event.id} event={event} />)}
    </ul>
  );
}
