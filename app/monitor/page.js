'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Activity, Cpu, Eraser, HardDrive, MemoryStick, Timer, Trash2 } from 'lucide-react';

const WINDOWS = [
  { key: '5m', label: '5分钟', sec: 300 },
  { key: '30m', label: '30分钟', sec: 1800 },
  { key: '1h', label: '1小时', sec: 3600 },
  { key: '6h', label: '6小时', sec: 21600 },
];

const POLL_MS = 5000;

// 颜色全部走主题变量，深浅色下都能自适应（recharts 会把值写进 SVG 属性）。
const C = {
  accent: 'var(--accent)',
  success: 'var(--success)',
  warning: 'var(--warning)',
  danger: 'var(--error-strong)',
  text: 'var(--text-secondary)',
  grid: 'color-mix(in srgb, var(--outline-variant, #999) 25%, transparent)',
  card: 'var(--surface-card)',
};

function tone(pct) {
  if (pct == null) return C.text;
  if (pct >= 90) return C.danger;
  if (pct >= 70) return C.warning;
  return C.accent;
}

function fmtBytes(n) {
  const v = Number(n || 0);
  if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(v >= 1024 ** 3 * 10 ? 0 : 1)} GiB`;
  if (v >= 1024 ** 2) return `${(v / 1024 ** 2).toFixed(1)} MiB`;
  if (v >= 1024) return `${(v / 1024).toFixed(0)} KiB`;
  return `${v} B`;
}

function fmtPct(n) {
  if (n == null || Number.isNaN(n)) return '—';
  return `${n.toFixed(1)}%`;
}

function fmtUptime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分钟`;
}

function fmtClock(t, withSec) {
  const d = new Date(t);
  return d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    ...(withSec ? { second: '2-digit' } : {}),
  });
}

// -------------------------------------------------------------- 基础卡片

function SectionTitle({ children }) {
  return (
    <h2 className="px-1 text-label-md font-semibold tracking-wide text-[var(--text-secondary)]">
      {children}
    </h2>
  );
}

function StatCard({ icon: Icon, label, value, sub, barPct, toneColor }) {
  const color = toneColor ?? tone(barPct);
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-3.5">
      <div className="flex items-center gap-2 text-label-md text-[var(--text-tertiary, var(--text-secondary))]">
        {Icon ? <Icon size={14} /> : null}
        <span>{label}</span>
      </div>
      <div className="mt-1.5 text-headline-lg font-bold tabular-nums" style={{ color }}>
        {value}
      </div>
      {sub ? (
        <div className="mt-0.5 text-body-sm text-[var(--text-secondary)]">{sub}</div>
      ) : null}
      {barPct != null ? (
        <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-[var(--bg-tertiary)]">
          <div
            className="h-full rounded-full transition-all duration-500"
            style={{ width: `${Math.min(100, Math.max(0, barPct))}%`, background: color }}
          />
        </div>
      ) : null}
    </div>
  );
}

function DiskCard({ disk }) {
  const color = tone(disk.usedPct);
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="flex items-center gap-2 text-label-md font-semibold text-[var(--text-primary)]">
          <HardDrive size={14} />
          {disk.label}
        </span>
        <span className="text-label-md tabular-nums" style={{ color }}>
          {fmtPct(disk.usedPct)}
        </span>
      </div>
      <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-[var(--bg-tertiary)]">
        <div
          className="h-full rounded-full transition-all duration-500"
          style={{ width: `${Math.min(100, disk.usedPct)}%`, background: color }}
        />
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-body-sm text-[var(--text-secondary)]">
        <span>
          已用 <b className="tabular-nums text-[var(--text-primary)]">{fmtBytes(disk.usedBytes)}</b>
          {' / '}{fmtBytes(disk.totalBytes)}
        </span>
        <span>剩余 {fmtBytes(disk.availBytes)}</span>
        <span className="font-mono">{disk.path}</span>
        <span className="opacity-70">{disk.fsType}</span>
      </div>
    </div>
  );
}

function CoreGrid({ cores }) {
  if (!cores?.length) return null;
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-3.5">
      <div className="mb-3 flex items-center justify-between">
        <span className="text-label-md font-semibold text-[var(--text-primary)]">
          每核使用率
        </span>
        <span className="text-body-sm text-[var(--text-secondary)]">{cores.length} 核</span>
      </div>
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${cores.length}, minmax(0, 1fr))` }}>
        {cores.map((pct, i) => (
          <div key={i} className="flex flex-col items-center gap-1">
            <div className="flex h-20 w-full items-end overflow-hidden rounded bg-[var(--bg-tertiary)]">
              <div
                className="w-full rounded-t transition-all duration-500"
                style={{
                  height: `${Math.min(100, Math.max(pct ?? 0, 1.5))}%`,
                  background: tone(pct ?? 0),
                }}
              />
            </div>
            <span className="text-[11px] tabular-nums text-[var(--text-secondary)]">
              C{i} {pct == null ? '' : Math.round(pct)}%
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// -------------------------------------------------------------- 图表

function chartAxisProps() {
  return {
    stroke: 'var(--outline-variant)',
    fontSize: 11,
    tickLine: false,
    tick: { fill: 'var(--text-secondary)' },
  };
}

function ChartTooltip({ active, payload, label, formatter }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-md border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-2 text-label-md shadow-lg">
      <div className="mb-1 text-[var(--text-secondary)]">{fmtClock(label, true)}</div>
      {payload.map((p) => (
        <div key={p.dataKey} className="flex items-center gap-2 tabular-nums">
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: p.color }} />
          <span className="text-[var(--text-secondary)]">{p.name}</span>
          <b className="ml-auto text-[var(--text-primary)]">
            {formatter ? formatter(p.dataKey, p.value) : p.value}
          </b>
        </div>
      ))}
    </div>
  );
}

function ChartCard({ title, right, height = 220, children }) {
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 pb-3 pt-3.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-label-md font-semibold text-[var(--text-primary)]">{title}</h3>
        {right ? <div className="text-body-sm text-[var(--text-secondary)]">{right}</div> : null}
      </div>
      <div style={{ height }}>
        <ResponsiveContainer width="100%" height="100%">
          {children}
        </ResponsiveContainer>
      </div>
    </div>
  );
}

// -------------------------------------------------------------- 进程表

function ProcTable({ title, rows, valueKey, fmt }) {
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-3.5">
      <h3 className="mb-2 text-label-md font-semibold text-[var(--text-primary)]">{title}</h3>
      <table className="w-full table-fixed text-body-sm">
        <tbody>
          {rows.map((p) => (
            <tr key={p.pid} className="border-b border-[color-mix(in_srgb,var(--border)_40%,transparent)] last:border-0">
              <td className="w-[52%] truncate py-1.5 pr-2 text-[var(--text-primary)]" title={p.cmd}>
                {p.name}
              </td>
              <td className="w-[33%] whitespace-nowrap py-1.5 pr-2 font-mono text-[var(--text-secondary)]">
                {p.pid}
                {p.uid != null ? <span className="opacity-60"> ·uid{p.uid}</span> : null}
              </td>
              <td className="w-[15%] py-1.5 text-right tabular-nums text-[var(--text-primary)]">
                {fmt(p[valueKey])}
              </td>
            </tr>
          ))}
          {!rows.length ? (
            <tr><td className="py-2 text-[var(--text-secondary)]">暂无数据</td></tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

// -------------------------------------------------------------- 页面

export default function MonitorPage() {
  const [payload, setPayload] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [auto, setAuto] = useState(true);
  const [windowKey, setWindowKey] = useState('5m');
  const [lastSync, setLastSync] = useState(null);
  const mounted = useRef(true);
  // 「释放资源」：缓存目标占用 + 正在清理的目标 id + 上一次清理的结果提示。
  const [cleanup, setCleanup] = useState(null);
  const [cleaning, setCleaning] = useState(null);
  const [cleanupNote, setCleanupNote] = useState(null);
  // 「一键清理运行内存」：宿主页缓存释放（走特权助手 /api/monitor/purge）。
  const [purging, setPurging] = useState(false);
  const [purgeNote, setPurgeNote] = useState(null);

  useEffect(() => () => { mounted.current = false; }, []);

  const winSec = useMemo(
    () => (WINDOWS.find((w) => w.key === windowKey)?.sec ?? 300),
    [windowKey],
  );

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    try {
      const res = await fetch(`/api/monitor?window=${winSec}`, { cache: 'no-store' });
      const json = await res.json();
      if (!mounted.current) return;
      if (json.ok) {
        setPayload(json);
        setError(null);
        setLastSync(fmtClock(Date.now(), true));
      } else {
        setError(json.message || json.error || `HTTP ${res.status}`);
      }
    } catch (e) {
      if (mounted.current) setError(String(e?.message || e));
    } finally {
      if (mounted.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [winSec]);

  useEffect(() => {
    load();
  }, [load]);

  // 缓存占用不参与 5s 轮询（变化频率低），挂载时拉一次，清理后再拉。
  const loadCleanup = useCallback(async () => {
    try {
      const res = await fetch('/api/monitor/cleanup', { cache: 'no-store' });
      const json = await res.json();
      if (mounted.current && json.ok) setCleanup(json.targets);
    } catch {
      // 占用列表拉不到不影响监控主体，静默留给下次清理后重试。
    }
  }, []);

  useEffect(() => {
    loadCleanup();
  }, [loadCleanup]);

  const handleCleanup = useCallback(
    async (target) => {
      const tip =
        target.files > 0
          ? `清空「${target.label}」？共 ${fmtBytes(target.bytes)} · ${target.files} 个文件，之后查看对应内容时会按需自动重建。`
          : `「${target.label}」目前是空的，确认执行清理？`;
      if (!window.confirm(tip)) return;
      setCleaning(target.id);
      setCleanupNote(null);
      try {
        const res = await fetch('/api/monitor/cleanup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target: target.id }),
        });
        const json = await res.json();
        if (!mounted.current) return;
        if (json.ok) {
          setCleanupNote(
            json.freedFiles > 0
              ? `已释放「${target.label}」${fmtBytes(json.freedBytes)} · ${json.freedFiles} 个文件`
              : `「${target.label}」没有可释放的文件`,
          );
        } else {
          setCleanupNote(`清理失败：${json.message || json.error || `HTTP ${res.status}`}`);
        }
      } catch (e) {
        if (mounted.current)
          setCleanupNote(`清理请求失败：${String(e?.message || e)}`);
      } finally {
        if (mounted.current) {
          setCleaning(null);
          loadCleanup();
        }
      }
    },
    [loadCleanup],
  );

  // 一键清理运行内存：让宿主 drop 掉可回收页缓存，再刷新快照看效果。
  const handlePurge = useCallback(async () => {
    if (
      !window.confirm(
        '一键清理运行内存？\n\n将执行 sync 并把系统页缓存（buff/cache）标记为可回收。\n不会结束任何进程、不会删除任何数据；之后读取文件会按需重新缓存。',
      )
    ) {
      return;
    }
    setPurging(true);
    setPurgeNote(null);
    try {
      const res = await fetch('/api/monitor/purge', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!mounted.current) return;
      if (json.ok) {
        const freed = Number(json.freedCacheBytes || 0);
        setPurgeNote(
          freed > 0
            ? `已释放页缓存 ${fmtBytes(freed)}`
            : '页缓存已处于低位，本次没有可释放的缓存',
        );
        load(true);
      } else {
        setPurgeNote(`清理失败：${json.message || json.error || `HTTP ${res.status}`}`);
      }
    } catch (e) {
      if (mounted.current) setPurgeNote(`清理请求失败：${String(e?.message || e)}`);
    } finally {
      if (mounted.current) setPurging(false);
    }
  }, [load]);

  // 自动刷新：仅页面可见且开关打开时轮询，切走标签页不浪费带宽。
  useEffect(() => {
    if (!auto) return undefined;
    const tick = () => {
      if (document.visibilityState === 'visible') load(true);
    };
    const id = setInterval(tick, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') load(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [auto, load]);

  const meta = payload?.meta;
  const snap = payload?.snapshot;
  const series = useMemo(() => payload?.series || [], [payload]);
  const cpu = snap?.cpu;
  const mem = snap?.mem;
  const io = snap?.io;
  const memTotalGB = mem ? mem.totalBytes / 1024 ** 3 : 0;
  const memPct = mem ? (mem.usedBytes / mem.totalBytes) * 100 : null;
  const cores = meta?.cores || 0;
  const load1 = cpu?.load?.[0];
  const loadPct = load1 != null && cores ? (load1 / cores) * 100 : null;

  // 最新点没有值时用 0 占位，避免 area 基线跳动
  const chartData = useMemo(
    () =>
      series.map((s) => ({
        ...s,
        memTotalGB,
      })),
    [series, memTotalGB],
  );

  return (
    <div data-page="monitor" className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-headline-lg font-bold tracking-tight text-[var(--text-primary)]">
          资源监控
          <span className="ml-2 align-middle text-label-md font-normal text-[var(--text-secondary)]">
            {meta ? `${meta.hostname} · ${meta.cores} 核 · ` : ''}
            {lastSync ? `刷新于 ${lastSync}` : ''}
          </span>
        </h1>
        <div className="flex items-center gap-2">
          <div className="hidden rounded-md border border-[var(--border)] bg-[var(--surface-card)] p-0.5 sm:flex">
            {WINDOWS.map((w) => (
              <button
                key={w.key}
                type="button"
                onClick={() => setWindowKey(w.key)}
                className={`rounded px-2.5 py-1 text-label-md transition-colors ${
                  windowKey === w.key
                    ? 'bg-[var(--accent)] text-[var(--text-inverse, #fff)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {w.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setAuto((v) => !v)}
            aria-pressed={auto}
            className={`rounded-md border px-3 py-1.5 text-label-md transition-colors ${
              auto
                ? 'border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]'
                : 'border-[var(--border)] bg-[var(--surface-card)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            {auto ? '自动 5s' : '自动暂停'}
          </button>
          <button
            type="button"
            onClick={() => load(true)}
            disabled={refreshing || loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-3 py-1.5 text-label-md font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
          >
            <span className={refreshing ? 'inline-block animate-spin' : 'inline-block'}>⟳</span>
            {refreshing ? '读取中' : '刷新'}
          </button>
        </div>
      </header>

      {/* 移动端窗口选择 */}
      <div className="flex rounded-md border border-[var(--border)] bg-[var(--surface-card)] p-0.5 sm:hidden">
        {WINDOWS.map((w) => (
          <button
            key={w.key}
            type="button"
            onClick={() => setWindowKey(w.key)}
            className={`flex-1 rounded px-2 py-1.5 text-label-md ${
              windowKey === w.key
                ? 'bg-[var(--accent)] text-[var(--text-inverse, #fff)]'
                : 'text-[var(--text-secondary)]'
            }`}
          >
            {w.label}
          </button>
        ))}
      </div>

      {loading && !payload ? (
        <p className="text-body-lg text-[var(--text-secondary)]">采集中…</p>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3.5 text-body-md text-amber-200">
          {error}
          {payload ? '（下面显示的是上次成功读取的数据）' : ''}
        </div>
      ) : null}

      {snap ? (
        <>
          {/* 概览卡片 */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard
              icon={Cpu}
              label="CPU 使用率"
              value={fmtPct(cpu.usagePct)}
              barPct={cpu.usagePct}
              sub={cpu.cores?.length ? `负载 ${cpu.load[0].toFixed(2)} / ${cpu.load[1].toFixed(2)} / ${cpu.load[2].toFixed(2)}` : ''}
            />
            <StatCard
              icon={MemoryStick}
              label="内存使用率"
              value={fmtPct(memPct)}
              barPct={memPct}
              sub={`已用 ${fmtBytes(mem.usedBytes)} / ${fmtBytes(mem.totalBytes)}`}
            />
            <StatCard
              icon={Activity}
              label="系统负载 (1m)"
              value={load1 != null ? load1.toFixed(2) : '—'}
              barPct={loadPct}
              sub={
                io
                  ? `读写 ${io.readBytesPerSec > 1024 ** 2 ? fmtBytes(io.readBytesPerSec) + '/s' : (io.readBytesPerSec / 1024 ** 2).toFixed(2) + ' MiB/s'} · ${(io.readIops + io.writeIops).toFixed(0)} IOPS`
                  : ''
              }
            />
            <StatCard
              icon={Timer}
              label="已运行"
              value={fmtUptime(meta?.uptimeSec)}
              sub={meta ? `${meta.platform}` : ''}
            />
          </div>

          {/* 趋势图 */}
          <section className="space-y-2.5">
            <SectionTitle>使用趋势</SectionTitle>
            <div className="grid gap-3 xl:grid-cols-2">
              <ChartCard
                title="CPU 使用率（整机）"
                right={cpu.usagePct == null ? '' : fmtPct(cpu.usagePct)}
              >
                <AreaChart data={chartData} margin={{ top: 6, right: 8, left: -18, bottom: 0 }}>
                  <defs>
                    <linearGradient id="gCpu" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.45} />
                      <stop offset="100%" stopColor="var(--accent)" stopOpacity={0.05} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke={C.grid} strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={(t) => fmtClock(t)} {...chartAxisProps()} />
                  <YAxis domain={[0, 100]} unit="%" width={54} {...chartAxisProps()} />
                  <Tooltip content={<ChartTooltip formatter={(_k, v) => fmtPct(v)} />} />
                  <Area type="monotone" dataKey="cpu" name="CPU" stroke="var(--accent)" strokeWidth={2} fill="url(#gCpu)" isAnimationActive={false} dot={false} />
                  <ReferenceLine y={90} stroke="var(--error-strong)" strokeDasharray="4 4" />
                </AreaChart>
              </ChartCard>

              <ChartCard
                title="内存构成（堆叠）"
                right={`共 ${memTotalGB.toFixed(1)} GiB`}
              >
                <AreaChart data={chartData} margin={{ top: 6, right: 8, left: -18, bottom: 0 }}>
                  <CartesianGrid stroke={C.grid} strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={(t) => fmtClock(t)} {...chartAxisProps()} />
                  <YAxis domain={[0, Math.ceil(memTotalGB) || 'auto']} unit=" GiB" width={62} {...chartAxisProps()} />
                  <Tooltip
                    content={
                      <ChartTooltip
                        formatter={(_k, v) => `${Number(v).toFixed(2)} GiB`}
                      />
                    }
                  />
                  <Legend wrapperStyle={{ fontSize: 11, color: C.text }} iconSize={9} />
                  <Area type="monotone" stackId="mem" dataKey="memUsedGB" name="应用占用" stroke="var(--accent)" strokeWidth={2} fill="var(--accent)" fillOpacity={0.5} isAnimationActive={false} dot={false} />
                  <Area type="monotone" stackId="mem" dataKey="memCacheGB" name="缓存/缓冲" stroke="var(--warning)" strokeWidth={2} fill="var(--warning)" fillOpacity={0.25} isAnimationActive={false} dot={false} />
                  <Area type="monotone" stackId="mem" dataKey="memFreeGB" name="空闲" stroke="var(--success)" strokeWidth={1.5} fill="var(--success)" fillOpacity={0.12} isAnimationActive={false} dot={false} />
                </AreaChart>
              </ChartCard>

              <ChartCard title="磁盘吞吐（所有物理盘合计）">
                <LineChart data={chartData} margin={{ top: 6, right: 8, left: -18, bottom: 0 }}>
                  <CartesianGrid stroke={C.grid} strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={(t) => fmtClock(t)} {...chartAxisProps()} />
                  <YAxis unit="" width={54} allowDecimals {...chartAxisProps()} />
                  <Tooltip
                    content={
                      <ChartTooltip
                        formatter={(key, v) =>
                          `${Number(v).toFixed(2)} MiB/s`
                        }
                      />
                    }
                  />
                  <Legend wrapperStyle={{ fontSize: 11, color: C.text }} iconSize={9} />
                  <Line type="monotone" dataKey="readMBs" name="读取" stroke="var(--accent)" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Line type="monotone" dataKey="writeMBs" name="写入" stroke="var(--error-container, #fa746f)" strokeWidth={2} dot={false} isAnimationActive={false} />
                </LineChart>
              </ChartCard>

              <ChartCard
                title="系统负载（1 分钟均值）"
                right={cores ? `虚线为 ${cores} 核满载` : ''}
              >
                <LineChart data={chartData} margin={{ top: 6, right: 8, left: -18, bottom: 0 }}>
                  <CartesianGrid stroke={C.grid} strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={(t) => fmtClock(t)} {...chartAxisProps()} />
                  <YAxis width={44} {...chartAxisProps()} />
                  <Tooltip content={<ChartTooltip formatter={(_k, v) => Number(v).toFixed(2)} />} />
                  <Line type="monotone" dataKey="load1" name="Load 1m" stroke="var(--success)" strokeWidth={2} dot={false} isAnimationActive={false} />
                  {cores ? <ReferenceLine y={cores} stroke="var(--text-secondary)" strokeDasharray="4 4" /> : null}
                </LineChart>
              </ChartCard>
            </div>
          </section>

          {/* 每核 + 磁盘容量 */}
          <section className="space-y-2.5">
            <SectionTitle>每核与磁盘容量</SectionTitle>
            <div className="grid gap-3 xl:grid-cols-2">
              <CoreGrid cores={cpu.cores} />
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
                {(snap.disks || []).map((d) => (
                  <DiskCard key={d.path} disk={d} />
                ))}
              </div>
            </div>
          </section>

          {/* 运行内存 —— 宿主页缓存一键释放（需要 services/host-purge 特权助手） */}
          <section className="space-y-2.5">
            <SectionTitle>运行内存</SectionTitle>
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 text-body-md font-medium text-[var(--text-primary)]">
                  系统页缓存（buff/cache）
                  <span className="font-mono text-label-md tabular-nums text-[var(--text-secondary)]">
                    {fmtBytes((mem.cacheBytes || 0) + (mem.buffersBytes || 0))}
                  </span>
                </div>
                <p className="mt-0.5 text-body-sm text-[var(--text-secondary)]">
                  一键释放会把可回收的页缓存标记为空闲（sync + drop_caches），
                  不结束任何进程、不删除任何数据；之后读取文件会按需重新缓存，
                  代价是短期内磁盘读略慢。
                </p>
              </div>
              <button
                type="button"
                onClick={handlePurge}
                disabled={purging}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-3 py-1.5 text-label-md font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
              >
                <Eraser className={`h-3.5 w-3.5 ${purging ? 'animate-pulse' : ''}`} />
                {purging ? '清理中' : '一键清理运行内存'}
              </button>
            </div>
            {purgeNote ? (
              <p
                className={`px-1 text-body-sm ${
                  purgeNote.startsWith('清理失败') || purgeNote.startsWith('清理请求失败')
                    ? 'text-[var(--error-strong)]'
                    : 'text-[var(--success)]'
                }`}
              >
                {purgeNote}
              </p>
            ) : null}
          </section>

          {/* 释放资源 —— 只收可再生缓存，用户数据不在白名单里 */}
          <section className="space-y-2.5">
            <SectionTitle>释放资源</SectionTitle>
            <p className="px-1 text-body-sm text-[var(--text-secondary)]">
              只列出可再生的缓存目录：清掉后查看对应内容时会按需自动重新下载或渲染，
              笔记、邮件、作业提交记录等用户数据不受影响。
            </p>
            <div className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--surface-card)]">
              {(cleanup || []).map((t) => (
                <div
                  key={t.id}
                  className="flex flex-wrap items-center gap-3 border-b border-[color-mix(in_srgb,var(--border)_40%,transparent)] px-4 py-3 last:border-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2 text-body-md font-medium text-[var(--text-primary)]">
                      {t.label}
                      <span className="font-mono text-label-md tabular-nums text-[var(--text-secondary)]">
                        {fmtBytes(t.bytes)} · {t.files} 个文件
                      </span>
                    </div>
                    <p className="mt-0.5 text-body-sm text-[var(--text-secondary)]">
                      {t.desc}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={cleaning != null}
                    onClick={() => handleCleanup(t)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-3 py-1.5 text-label-md font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--error-strong)] hover:text-[var(--error-strong)] disabled:opacity-50"
                  >
                    <Trash2
                      className={`h-3.5 w-3.5 ${cleaning === t.id ? 'animate-spin' : ''}`}
                    />
                    {cleaning === t.id ? '清理中' : '清理'}
                  </button>
                </div>
              ))}
              {!cleanup ? (
                <p className="px-4 py-3 text-body-sm text-[var(--text-secondary)]">
                  读取缓存占用…
                </p>
              ) : null}
            </div>
            {cleanupNote ? (
              <p
                className={`px-1 text-body-sm ${
                  cleanupNote.startsWith('清理失败')
                    ? 'text-[var(--error-strong)]'
                    : 'text-[var(--success)]'
                }`}
              >
                {cleanupNote}
              </p>
            ) : null}
          </section>

          {/* 进程 */}
          {snap.processes ? (
            <section className="space-y-2.5">
              <SectionTitle>
                {snap.processes.scope === 'host'
                  ? `资源大户（进程） · 整机 ${snap.processes.procTotal ?? 0} 个进程`
                  : '资源大户（进程）'}
              </SectionTitle>
              <p className="px-1 text-body-sm text-[var(--text-secondary)]">
                {snap.processes.scope === 'container'
                  ? '进程列表受容器 PID 隔离限制，只覆盖 WorkDash 自身；上方 CPU/内存/磁盘均为宿主机整机数据。'
                  : '与上方指标同域（整机口径）。CPU% 按单核计（top 风格），多线程进程可超过 100%；·uidN 为进程属主。'}
              </p>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                <ProcTable
                  title="CPU Top"
                  rows={snap.processes.topCpu}
                  valueKey="cpuPct"
                  fmt={(v) => fmtPct(v)}
                />
                <ProcTable
                  title="内存 Top (RSS)"
                  rows={snap.processes.topMem}
                  valueKey="rssBytes"
                  fmt={(v) => fmtBytes(v)}
                />
                {mem.swapTotalBytes > 0 ? (
                  <StatCard
                    label="Swap"
                    value={fmtPct((mem.swapUsedBytes / mem.swapTotalBytes) * 100)}
                    barPct={(mem.swapUsedBytes / mem.swapTotalBytes) * 100}
                    sub={`${fmtBytes(mem.swapUsedBytes)} / ${fmtBytes(mem.swapTotalBytes)}`}
                  />
                ) : null}
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
