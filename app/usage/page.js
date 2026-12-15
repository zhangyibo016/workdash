'use client';

import { useCallback, useEffect, useState } from 'react';

const LIMIT_META = {
  budget_daily_rmb: { label: '今日花费', group: 'budget', fmt: yuan },
  budget_weekly_rmb: { label: '本周花费', group: 'budget', fmt: yuan },
  budget_monthly_rmb: { label: '本月花费', group: 'budget', fmt: yuan },
  tokens_per_minute: { label: '每分钟 Token', group: 'rate', fmt: tok },
  requests_per_minute: { label: '每分钟请求', group: 'rate', fmt: req },
  concurrent_requests: { label: '并发请求', group: 'rate', fmt: req },
};

function yuan(n) {
  return `¥${Number(n || 0).toFixed(2)}`;
}

function tok(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)} M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)} k`;
  return String(v);
}

function req(n) {
  return String(Math.round(Number(n || 0)));
}

function pct(used, limit) {
  if (!limit) return 0;
  return Math.min(100, Math.max(0, (used / limit) * 100));
}

function tone(p) {
  if (p >= 90) return 'var(--error-strong)';
  if (p >= 70) return 'var(--warning)';
  return 'var(--accent)';
}

function LimitCard({ limit }) {
  const meta = LIMIT_META[limit.name];
  if (!meta) return null;
  const used = Number(limit.used || 0);
  const reserved = Number(limit.reserved || 0);
  const limitValue = Number(limit.limit || 0);
  const p = pct(used, limitValue);
  const rp = pct(reserved, limitValue);
  const fmt = meta.fmt;
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-3.5">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <span className="text-label-md font-medium text-[var(--text-secondary)]">
          {meta.label}
        </span>
        <span className="tabular-nums text-body-md text-[var(--text-tertiary)]">
          {fmt(used)} / {fmt(limitValue)}
          {pct(used + reserved, limitValue) > p ? `（另预留 ${fmt(reserved)}）` : ''}
        </span>
      </div>
      <div
        role="progressbar"
        aria-valuenow={Math.round(p)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={meta.label}
        className="relative h-2 overflow-hidden rounded-full bg-[var(--bg-elevated)]"
      >
        <span
          className="absolute inset-y-0 left-0 rounded-full transition-all duration-500"
          style={{ width: `${p}%`, backgroundColor: tone(p) }}
        />
        {rp > p ? (
          <span
            className="absolute inset-y-0 rounded-full bg-[var(--outline-variant)] opacity-50"
            style={{ left: `${p}%`, width: `${Math.min(100 - p, rp - p)}%` }}
          />
        ) : null}
      </div>
      <div className="mt-1.5 text-right text-label-sm tabular-nums text-[var(--text-tertiary)]">
        {p.toFixed(1)}%
      </div>
    </div>
  );
}

function InfoCell({ label, value }) {
  return (
    <div className="flex items-baseline gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-2.5">
      <span className="text-headline-lg font-bold leading-none tabular-nums text-[var(--text-primary)]">
        {value}
      </span>
      <span className="truncate text-label-md text-[var(--text-tertiary)]">{label}</span>
    </div>
  );
}

export default function UsagePage() {
  const [state, setState] = useState({ loading: true, error: null, payload: null });
  const [refreshing, setRefreshing] = useState(false);
  const [lastSync, setLastSync] = useState(null);

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    try {
      const res = await fetch('/api/usage', { cache: 'no-store' });
      const json = await res.json();
      if (json.ok) {
        setState({
          loading: false,
          error: null,
          payload: json,
        });
        setLastSync(
          new Date().toLocaleTimeString('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          }),
        );
      } else {
        setState((prev) => ({
          loading: false,
          error: json.message || json.error || `HTTP ${res.status}`,
          payload: prev.payload,
        }));
      }
    } catch (e) {
      setState((prev) => ({
        loading: false,
        error: String(e?.message || e),
        payload: prev.payload,
      }));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const data = state.payload?.data;
  const limits = Array.isArray(data?.limits) ? data.limits : [];
  const budgets = limits.filter((l) => LIMIT_META[l.name]?.group === 'budget');
  const rates = limits.filter((l) => LIMIT_META[l.name]?.group === 'rate');
  const others = limits.filter((l) => !LIMIT_META[l.name]);

  return (
    <div data-page="usage" className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-headline-lg font-bold tracking-tight text-[var(--text-primary)]">
          模型用量
          <span className="ml-2 align-middle text-label-md font-normal text-[var(--text-tertiary)]">
            School 网关配额
            {lastSync ? ` · 刷新于 ${lastSync}` : ''}
          </span>
        </h1>
        <button
          type="button"
          onClick={() => load(true)}
          disabled={refreshing || state.loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-3 py-1.5 text-label-md font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
        >
          <span className={refreshing ? 'inline-block animate-spin' : 'inline-block'}>
            ⟳
          </span>
          {refreshing ? '读取中' : '刷新'}
        </button>
      </header>

      {state.loading && !data ? (
        <p className="text-body-lg text-[var(--text-secondary)]">加载中…</p>
      ) : null}

      {state.error ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3.5 text-body-md leading-relaxed text-amber-200">
          {state.error}
          {data ? '（下面显示的是上次成功读取的数据）' : ''}
        </div>
      ) : null}

      {data ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoCell label="账号" value={data.user ?? '—'} />
            <InfoCell label="角色" value={data.role ?? '—'} />
            <InfoCell label="策略" value={data.policy ?? '—'} />
            <InfoCell label="时区" value={data.timezone ?? '—'} />
          </div>

          {budgets.length > 0 ? (
            <section className="space-y-2.5">
              <h2 className="px-1 text-label-md font-semibold tracking-wide text-[var(--text-secondary)]">
                预算
              </h2>
              <div className="grid gap-3 sm:grid-cols-3">
                {budgets.map((l) => (
                  <LimitCard key={l.name} limit={l} />
                ))}
              </div>
            </section>
          ) : null}

          {rates.length > 0 ? (
            <section className="space-y-2.5">
              <h2 className="px-1 text-label-md font-semibold tracking-wide text-[var(--text-secondary)]">
                速率
              </h2>
              <div className="grid gap-3 sm:grid-cols-3">
                {rates.map((l) => (
                  <LimitCard key={l.name} limit={l} />
                ))}
              </div>
            </section>
          ) : null}

          {data.realtime ? (
            <section className="space-y-2.5">
              <h2 className="px-1 text-label-md font-semibold tracking-wide text-[var(--text-secondary)]">
                实时
              </h2>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                <InfoCell
                  label="活跃会话"
                  value={`${data.realtime.active_sessions ?? 0}${
                    data.realtime.concurrent_session_limit
                      ? ` / ${data.realtime.concurrent_session_limit}`
                      : ''
                  }`}
                />
                <InfoCell
                  label="单会话上限"
                  value={
                    data.realtime.max_session_minutes
                      ? `${data.realtime.max_session_minutes} 分钟`
                      : '—'
                  }
                />
                <InfoCell
                  label="密钥"
                  value={data.key_id ? `${String(data.key_id).slice(0, 8)}…` : '—'}
                />
              </div>
            </section>
          ) : null}

          {others.length > 0 ? (
            <section className="space-y-2.5">
              <h2 className="px-1 text-label-md font-semibold tracking-wide text-[var(--text-secondary)]">
                其它
              </h2>
              <div className="grid gap-3 sm:grid-cols-3">
                {others.map((l) => (
                  <LimitCard key={l.name} limit={l} />
                ))}
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
