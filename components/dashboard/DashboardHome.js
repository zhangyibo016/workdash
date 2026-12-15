'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import SuggestionsPanel from './SuggestionsPanel';

/**
 * v3 工作台首页：真实数据面板。
 * 建议（AI 编排，动态版面）/ 云谷小课堂（重点）/ 待办 / 主机状态 / 真实页面入口。
 */
const QUICK_LINKS = [
  { href: '/kanban', label: 'Kanban' },
  { href: '/projects', label: 'Projects' },
  { href: '/calendar', label: 'Calendar' },
  { href: '/meetings', label: 'Meetings' },
  { href: '/mail', label: 'Mail' },
  { href: '/chat', label: 'Chat' },
  { href: '/gitlab', label: 'GitLab' },
  { href: '/yungu', label: '云谷小课堂' },
  { href: '/english', label: '英语学习' },
  { href: '/fine-tune', label: '训练场' },
  { href: '/usage', label: '模型用量' },
  { href: '/settings', label: '设置' },
];

function pad(value) {
  return String(value).padStart(2, '0');
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(v);
}

function fmtGb(bytes) {
  return `${(Number(bytes || 0) / 1024 ** 3).toFixed(1)}G`;
}

function useJson(url) {
  const [state, setState] = useState({
    loading: true,
    data: null,
    error: false,
  });
  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    fetch(url, { cache: 'no-store', signal: controller.signal })
      .then((r) =>
        r.ok ? r.json() : Promise.reject(new Error(String(r.status))),
      )
      .then((data) => {
        if (alive) setState({ loading: false, data, error: false });
      })
      .catch(() => {
        if (alive) setState({ loading: false, data: null, error: true });
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [url]);
  return state;
}

function Panel({ title, action, href, children, className = '' }) {
  return (
    <section className={`hud-panel flex flex-col p-5 ${className}`}>
      <header className="flex items-baseline justify-between gap-3 border-b border-[var(--border)] pb-2.5">
        <h2 className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
          {title}
        </h2>
        {href ? (
          <Link
            href={href}
            className="hud-mono shrink-0 text-[0.6875rem] text-[var(--text-tertiary)] transition-colors hover:text-[var(--accent)]"
          >
            {action || '查看'} →
          </Link>
        ) : null}
      </header>
      <div className="mt-3.5 flex-1">{children}</div>
    </section>
  );
}

function Stat({ label, value, hint, tone }) {
  const toneClass =
    tone === 'warn'
      ? 'text-[#ffa66c]'
      : tone === 'good'
        ? 'text-[var(--accent)]'
        : 'text-[var(--text-primary)]';
  return (
    <div>
      <div className="hud-label">{label}</div>
      <div className={`hud-mono mt-1 text-2xl leading-none ${toneClass}`}>
        {value}
      </div>
      {hint ? (
        <div className="mt-1 text-xs leading-snug text-[var(--text-tertiary)]">
          {hint}
        </div>
      ) : null}
    </div>
  );
}

function Bar({ used, limit, tone = 'accent' }) {
  const pct =
    limit > 0
      ? Math.min(100, Math.round((Number(used) / Number(limit)) * 100))
      : 0;
  return (
    <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-[var(--bg-tertiary)]">
      <div
        className={`h-full ${tone === 'warn' ? 'bg-[#ffa66c]' : 'bg-[var(--accent)]'}`}
        style={{ width: `${pct}%` }}
        aria-hidden="true"
      />
    </div>
  );
}

export default function DashboardHome() {
  const [now, setNow] = useState(() => new Date());
  const [online, setOnline] = useState(true);

  const yunguTasks = useJson('/api/yungu/tasks');
  const yunguSchedule = useJson('/api/yungu/schedule');
  const yunguMessages = useJson('/api/yungu/messages');
  const ocUsage = useJson('/api/opencode-usage');
  const budget = useJson('/api/usage');
  const tasks = useJson('/api/tasks?status=Todo&status=In%20Progress');
  const monitor = useJson('/api/monitor');
  const gitlab = useJson('/api/gitlab/summary');

  useEffect(() => {
    // 页面只显示到分钟（HH:MM），课程/逾期判断也只需分钟级精度。
    // 原来 1s 一跳会让整棵工作台（含建议面板）每秒重渲染一次；
    // 15s 足够跟手，同时把无意义的重渲染降低一个数量级。
    const timer = setInterval(() => setNow(new Date()), 15 * 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const nowHm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;

  const pending = useMemo(() => {
    const list = Array.isArray(yunguTasks.data?.pending)
      ? yunguTasks.data.pending
      : [];
    return list
      .slice()
      .sort(
        (a, b) => (a.deadlineTimeMillis || 0) - (b.deadlineTimeMillis || 0),
      );
  }, [yunguTasks.data]);

  // 今日课程：只保留还没上的课（上完的直接隐藏）。
  // 优先用 endTime/startTime 毫秒判断，没有精确时间时退回 HH:MM 比较。
  const allCourses = useMemo(() => {
    const days = Array.isArray(yunguSchedule.data?.days)
      ? yunguSchedule.data.days
      : [];
    const today = days.find((d) => d.date === todayStr);
    return (today?.entries || []).filter((e) => e.isCourse);
  }, [yunguSchedule.data, todayStr]);

  const courses = useMemo(() => {
    const nowMs = now.getTime();
    return allCourses.filter((course) => {
      const endMs = Number(course.endTime ?? course.startTime);
      if (Number.isFinite(endMs) && endMs > 0) return endMs > nowMs;
      const stamp = course.end || course.start;
      return stamp ? stamp >= nowHm : true;
    });
  }, [allCourses, now, nowHm]);

  const currentCourse = courses.find(
    (c) => (c.start || '') <= nowHm && (c.end || nowHm) > nowHm,
  );
  const nextCourse = courses.find((c) => (c.start || '') > nowHm);

  const taskList = Array.isArray(tasks.data) ? tasks.data : [];
  const overdue = taskList.filter(
    (t) =>
      t.whenDate &&
      new Date(t.whenDate) < now &&
      !/done|archived/i.test(t.status || ''),
  ).length;

  const totals = ocUsage.data?.totals || {};
  const tokens = totals.tokens || {};
  const limits = Array.isArray(budget.data?.data?.limits)
    ? budget.data.data.limits
    : [];
  const daily = limits.find((l) => l.name === 'budget_daily_rmb');
  const monthly = limits.find((l) => l.name === 'budget_monthly_rmb');

  const counts = yunguTasks.data?.counts || {};
  const yunguUnread = Number(
    yunguMessages.data?.remoteUnreadTotal ??
      yunguMessages.data?.entries?.filter((m) => !m.ifRead).length ??
      0,
  );

  const snap = monitor.data?.snapshot || {};
  const meta = monitor.data?.meta || {};
  const cpuPct = Math.round(Number(snap.cpu?.usagePct || 0));
  const memUsed = Number(snap.mem?.usedBytes || 0);
  const memTotal = Number(snap.mem?.totalBytes || 0);
  const memPct = memTotal ? Math.round((memUsed / memTotal) * 100) : 0;
  const disk = Array.isArray(snap.disks) ? snap.disks[0] : null;
  const load1 = snap.cpu?.load?.[0];
  const uptimeHours = Math.round(Number(meta.uptimeSec || 0) / 3600);
  const gl = gitlab.data?.counts || {};

  const overdueYungu = (counts.allDelayedCount ?? 0) || 0;

  return (
    <div className="w-full">
      {/* 顶部条 */}
      <div className="mb-4 flex flex-col gap-2 border-b border-[var(--border)] pb-3 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between sm:gap-3">
        <div className="min-w-0">
          <p className="hud-label mb-1">Workspace / 今日总览</p>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h1 className="hud-serif text-2xl text-[var(--text-primary)] sm:text-3xl md:text-[2.5rem] md:leading-none">
              工作台
            </h1>
            <span className="hud-mono text-xs text-[var(--text-tertiary)]">
              {now.toLocaleDateString('zh-CN', { weekday: 'long' })}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-4 text-xs">
          <span className="hud-mono flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
            <i
              className={`inline-block h-1.5 w-1.5 rounded-full ${
                online ? 'bg-[var(--accent)]' : 'bg-[#ffa66c]'
              }`}
            />
            {online ? '在线' : '离线'}
          </span>
          <span className="hud-mono text-xs text-[var(--text-tertiary)]">
            {todayStr}
          </span>
          <span className="hud-mono text-xs text-[var(--text-secondary)]">
            {nowHm}
          </span>
        </div>
      </div>

      {/* 建议：AI 编排的动态版面，放在最显眼的位置 */}
      <SuggestionsPanel />

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* 云谷小课堂 —— 重点模块 */}
        <Panel
          title="云谷小课堂"
          action="打开"
          href="/yungu"
          className="lg:col-span-8"
        >
          <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
            <Stat
              label="待交"
              value={pending.length}
              tone={pending.length ? 'warn' : 'good'}
            />
            <Stat label="今日截止" value={counts.dueTodayCount ?? 0} />
            <Stat label="明日截止" value={counts.dueTomorrowCount ?? 0} />
            <Stat
              label="逾期"
              value={overdueYungu}
              tone={overdueYungu ? 'warn' : 'default'}
            />
            <Stat
              label="今日课程"
              value={courses.length}
              hint={
                allCourses.length > courses.length
                  ? `共 ${allCourses.length} 节 · 已上 ${allCourses.length - courses.length}`
                  : undefined
              }
            />
            <Stat label="未读消息" value={yunguUnread} />
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            {/* 待交作业 */}
            <div>
              <div className="mb-1 flex items-baseline justify-between">
                <span className="hud-label">待交作业</span>
                <span className="hud-mono text-xs text-[var(--text-tertiary)]">
                  {pending.length} 条
                </span>
              </div>
              <ul className="max-h-[224px] divide-y divide-[var(--border)] overflow-y-auto pr-1">
                {yunguTasks.loading ? (
                  <li className="py-2 text-sm text-[var(--text-tertiary)]">
                    读取中…
                  </li>
                ) : pending.length === 0 ? (
                  <li className="py-2 text-sm text-[var(--text-tertiary)]">
                    没有待交作业
                  </li>
                ) : (
                  pending.slice(0, 15).map((item) => {
                    const days = item.deadlineTimeMillis
                      ? Math.ceil(
                          (item.deadlineTimeMillis - now.getTime()) / 86400000,
                        )
                      : null;
                    return (
                      <li key={item.taskPublishId}>
                        <Link
                          href={`/yungu/task/${item.taskPublishId}`}
                          className="flex items-center justify-between gap-3 py-2 transition-colors hover:text-[var(--accent)]"
                        >
                          <span className="min-w-0">
                            <span className="block truncate text-sm text-[var(--text-primary)]">
                              {item.title}
                            </span>
                            <span className="mt-0.5 block truncate text-xs text-[var(--text-tertiary)]">
                              {item.courseName} · {item.doTaskStatus}
                            </span>
                          </span>
                          <span className="shrink-0 text-right">
                            <span
                              className={`hud-mono block text-xs ${
                                days !== null && days < 0
                                  ? 'text-[#ffa66c]'
                                  : 'text-[var(--text-secondary)]'
                              }`}
                            >
                              {item.deadline}
                            </span>
                            {days !== null ? (
                              <span className="hud-mono block text-[0.625rem] text-[var(--text-tertiary)]">
                                {days < 0
                                  ? `逾期 ${-days} 天`
                                  : days === 0
                                    ? '今天截止'
                                    : `剩 ${days} 天`}
                              </span>
                            ) : null}
                          </span>
                        </Link>
                      </li>
                    );
                  })
                )}
              </ul>
            </div>

            {/* 今日课程 */}
            <div>
              <div className="mb-1 flex items-baseline justify-between">
                <span className="hud-label">今日课程</span>
                <span className="hud-mono text-xs text-[var(--text-tertiary)]">
                  {currentCourse
                    ? `进行中 ${currentCourse.start}`
                    : nextCourse
                      ? `下一节 ${nextCourse.start}`
                      : courses.length
                        ? '今日已结束'
                        : '无课'}
                </span>
              </div>
              <ul className="max-h-[168px] divide-y divide-[var(--border)] overflow-y-auto pr-1">
                {yunguSchedule.loading ? (
                  <li className="py-2 text-sm text-[var(--text-tertiary)]">
                    读取中…
                  </li>
                ) : courses.length === 0 ? (
                  <li className="py-2 text-sm text-[var(--text-tertiary)]">
                    {allCourses.length ? '今天的课都上完了' : '今天没有课'}
                  </li>
                ) : (
                  courses.map((course, index) => {
                    const isActive =
                      (currentCourse && course.start === currentCourse.start) ||
                      (nextCourse && course.start === nextCourse.start);
                    return (
                      <li
                        key={`${course.name}-${course.start}-${index}`}
                        className={`flex items-center justify-between gap-3 py-1.5 ${
                          isActive ? 'text-[var(--accent)]' : ''
                        }`}
                      >
                        <Link
                          href="/yungu?tab=schedule"
                          className="flex min-w-0 flex-1 items-center justify-between gap-3 transition-colors hover:text-[var(--accent)]"
                        >
                          <span className="truncate text-sm">
                            <span className="hud-mono mr-2 text-xs text-[var(--text-tertiary)]">
                              {course.start || '--:--'}
                            </span>
                            {course.name}
                          </span>
                          {shotLocation(course)}
                        </Link>
                      </li>
                    );
                  })
                )}
              </ul>
            </div>
          </div>
        </Panel>

        {/* 待办 */}
        <Panel
          title="待办"
          action="全部"
          href="/kanban"
          className="lg:col-span-4"
        >
          <div className="flex items-end gap-6">
            <Stat
              label="进行中"
              value={tasks.loading ? '··' : taskList.length}
              hint={`${overdue} 条逾期`}
              tone={overdue > 0 ? 'warn' : 'default'}
            />
            <Stat
              label="GITLAB 待办"
              value={gitlab.loading ? '··' : (gl.todos ?? 0)}
              hint={`失败流水线 ${gl.pipelineFailed ?? 0}`}
              tone={gl.pipelineFailed > 0 ? 'warn' : 'default'}
            />
          </div>
          <ul className="mt-3 divide-y divide-[var(--border)]">
            {tasks.loading ? (
              <li className="py-2 text-sm text-[var(--text-tertiary)]">
                读取中…
              </li>
            ) : taskList.length === 0 ? (
              <li className="py-2 text-sm text-[var(--text-tertiary)]">
                当前没有待办
              </li>
            ) : (
              taskList.slice(0, 3).map((task) => (
                <li key={task.id}>
                  <Link
                    href="/kanban"
                    className="flex items-center justify-between gap-3 py-2 transition-colors hover:text-[var(--accent)]"
                  >
                    <span className="truncate text-sm text-[var(--text-primary)]">
                      {task.title || task.name || '未命名任务'}
                    </span>
                    <span className="hud-mono shrink-0 text-xs text-[var(--text-tertiary)]">
                      {task.whenDate
                        ? new Date(task.whenDate).toLocaleDateString([], {
                            month: '2-digit',
                            day: '2-digit',
                          })
                        : '无日期'}
                    </span>
                  </Link>
                </li>
              ))
            )}
          </ul>
        </Panel>

        {/* 主机状态 */}
        <Panel
          title="系统状态"
          action="监控"
          href="/monitor"
          className="lg:col-span-4"
        >
          <div className="grid grid-cols-2 gap-4">
            <div>
              <div className="flex items-baseline justify-between">
                <span className="hud-label">CPU</span>
                <span className="hud-mono text-xs">
                  {monitor.loading ? '··' : `${cpuPct}%`}
                </span>
              </div>
              <Bar
                used={cpuPct}
                limit={100}
                tone={cpuPct > 85 ? 'warn' : 'accent'}
              />
              <div className="mt-1 text-[0.6875rem] text-[var(--text-tertiary)]">
                负载 {load1 !== undefined ? Number(load1).toFixed(2) : '—'} ·{' '}
                {meta.cores || '—'} 核
              </div>
            </div>
            <div>
              <div className="flex items-baseline justify-between">
                <span className="hud-label">内存</span>
                <span className="hud-mono text-xs">
                  {monitor.loading ? '··' : `${memPct}%`}
                </span>
              </div>
              <Bar
                used={memPct}
                limit={100}
                tone={memPct > 90 ? 'warn' : 'accent'}
              />
              <div className="mt-1 text-[0.6875rem] text-[var(--text-tertiary)]">
                {fmtGb(memUsed)} / {fmtGb(memTotal)}
              </div>
            </div>
            <div>
              <div className="flex items-baseline justify-between">
                <span className="hud-label">磁盘 /</span>
                <span className="hud-mono text-xs">
                  {monitor.loading
                    ? '··'
                    : `${Math.round(Number(disk?.usedPct || 0))}%`}
                </span>
              </div>
              <Bar
                used={disk?.usedPct || 0}
                limit={100}
                tone={disk?.usedPct > 90 ? 'warn' : 'accent'}
              />
              <div className="mt-1 text-[0.6875rem] text-[var(--text-tertiary)]">
                {disk
                  ? `${fmtGb(disk.usedBytes)} / ${fmtGb(disk.totalBytes)}`
                  : '—'}
              </div>
            </div>
            <div>
              <div className="hud-label">运行</div>
              <div className="hud-mono mt-1 text-lg leading-none text-[var(--text-primary)]">
                {monitor.loading ? '··' : `${uptimeHours}h`}
              </div>
              <div className="mt-1 truncate text-[0.6875rem] text-[var(--text-tertiary)]">
                {meta.hostname || '—'}
              </div>
            </div>
          </div>
        </Panel>

        {/* Token 用量 */}
        <Panel
          title="Token / 用量"
          action="明细"
          href="/opencode-usage"
          className="lg:col-span-4"
        >
          <div className="grid grid-cols-3 gap-3">
            <Stat
              label="总 TOKENS"
              value={ocUsage.loading ? '··' : fmtTokens(tokens.billable)}
              hint={`输入 ${fmtTokens(tokens.input)}`}
            />
            <Stat
              label="会话"
              value={ocUsage.loading ? '··' : (totals.sessions ?? 0)}
              hint={`输出 ${fmtTokens(tokens.output)}`}
            />
            <Stat
              label="费用"
              value={
                ocUsage.loading
                  ? '··'
                  : `¥${Number(totals.cost || 0).toFixed(2)}`
              }
              hint={`缓存 ${fmtTokens(tokens.cacheRead)}`}
            />
          </div>

          <div className="mt-4 space-y-3">
            <div>
              <div className="flex items-baseline justify-between">
                <span className="hud-label">今日预算</span>
                <span className="hud-mono text-xs text-[var(--text-secondary)]">
                  {daily
                    ? `¥${Number(daily.used).toFixed(2)} / ¥${daily.limit}`
                    : '—'}
                </span>
              </div>
              <Bar used={daily?.used || 0} limit={daily?.limit || 0} />
            </div>
            <div>
              <div className="flex items-baseline justify-between">
                <span className="hud-label">本月预算</span>
                <span className="hud-mono text-xs text-[var(--text-secondary)]">
                  {monthly
                    ? `¥${Number(monthly.used).toFixed(2)} / ¥${monthly.limit}`
                    : '—'}
                </span>
              </div>
              <Bar used={monthly?.used || 0} limit={monthly?.limit || 0} />
            </div>
          </div>
        </Panel>

        {/* 常用入口（原来的静态快捷入口，保留但降级为辅助） */}
        <Panel title="常用" className="lg:col-span-4">
          <div className="grid grid-cols-2 gap-x-3">
            {QUICK_LINKS.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="flex items-center justify-between gap-2 border-b border-[var(--border)] py-2 text-sm text-[var(--text-secondary)] transition-colors hover:text-[var(--accent)]"
              >
                <span className="truncate">{item.label}</span>
                <span
                  aria-hidden="true"
                  className="text-[var(--text-tertiary)]"
                >
                  →
                </span>
              </Link>
            ))}
          </div>
        </Panel>
      </div>
    </div>
  );
}

/** 课程地点只在存在时显示，保持读数克制 */
function shotLocation(course) {
  if (!course?.location) return null;
  return (
    <span className="hud-mono shrink-0 text-[0.625rem] text-[var(--text-tertiary)]">
      {course.location}
    </span>
  );
}
