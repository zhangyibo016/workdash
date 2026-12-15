'use client';

import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { RefreshCw } from 'lucide-react';

import { Input } from '@/components/ui/input';
import {
  SortableTableHead,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';

// 每一项对应 /api/opencode-usage 返回的一个会话（对话）。
// 列宽固定（表格用 table-fixed），窄屏下按断点逐级隐藏次要列，避免横向滚动。
const COLUMNS = [
  { key: 'title', label: '对话', align: 'left' },
  {
    key: 'model',
    label: '模型',
    align: 'left',
    className: 'hidden w-[170px] lg:table-cell',
  },
  { key: 'input', label: '输入', align: 'right', className: 'w-[84px]' },
  { key: 'output', label: '输出', align: 'right', className: 'w-[84px]' },
  {
    key: 'reasoning',
    label: '推理',
    align: 'right',
    className: 'hidden w-[88px] lg:table-cell',
  },
  {
    key: 'cacheRead',
    label: '缓存读',
    align: 'right',
    className: 'hidden w-[88px] xl:table-cell',
  },
  {
    key: 'cacheWrite',
    label: '缓存写',
    align: 'right',
    className: 'hidden w-[88px] xl:table-cell',
  },
  { key: 'cost', label: '花费', align: 'right', className: 'w-[80px]' },
  { key: 'updated', label: '最近活动', align: 'right', className: 'w-[96px]' },
];

const MODEL_ALIASES = {
  // school 与 deepseek 两个 provider 下都是同一个底层模型，统一显示名。
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4.1-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-pro': 'DeepSeek-V4-Pro',
};

// 数值列的默认排序方向是「大在前」，文本列是「字典序」。
const NUMERIC_KEYS = new Set([
  'input',
  'output',
  'reasoning',
  'cacheRead',
  'cacheWrite',
  'cost',
  'updated',
]);

function modelId(row) {
  if (!row.model?.id) return '';
  return MODEL_ALIASES[row.model.id] || row.model.id;
}

// 完整标识（provider/id · variant），用于排序、筛选与 tooltip。
function modelLabel(row) {
  if (!row.model?.id) return '—';
  const provider = row.model.providerID ? `${row.model.providerID}/` : '';
  const variant =
    row.model.variant && row.model.variant !== 'default'
      ? ` · ${row.model.variant}`
      : '';
  return `${provider}${modelId(row)}${variant}`;
}

const ACCESSORS = {
  title: (r) => String(r.title || '').toLowerCase(),
  model: (r) => modelLabel(r).toLowerCase(),
  input: (r) => r.tokens.input,
  output: (r) => r.tokens.output,
  reasoning: (r) => r.tokens.reasoning,
  cacheRead: (r) => r.tokens.cacheRead,
  cacheWrite: (r) => r.tokens.cacheWrite,
  cost: (r) => r.cost,
  updated: (r) => r.updated || 0,
};

function fmtTok(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000)
    return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)} M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)} k`;
  return String(v);
}

function fmtUsd(n) {
  const v = Number(n || 0);
  if (!v) return '$0';
  return `$${v < 1 ? v.toFixed(4) : v.toFixed(2)}`;
}

function fmtTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms);
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function InfoCell({ label, value, title }) {
  return (
    <div
      title={title}
      className="flex items-baseline gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-2.5"
    >
      <span className="text-headline-lg font-bold leading-none tabular-nums text-[var(--text-primary)]">
        {value}
      </span>
      <span className="truncate text-label-md text-[var(--text-tertiary)]">
        {label}
      </span>
    </div>
  );
}

export default function OpencodeUsagePage() {
  const [state, setState] = useState({
    loading: true,
    error: null,
    payload: null,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [lastSync, setLastSync] = useState(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState({ key: 'updated', dir: 'desc' });

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    try {
      const res = await fetch('/api/opencode-usage', { cache: 'no-store' });
      const json = await res.json();
      if (json.ok) {
        setState({ loading: false, error: null, payload: json });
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

  const sessions = useMemo(
    () =>
      Array.isArray(state.payload?.sessions) ? state.payload.sessions : [],
    [state.payload],
  );
  const totals = state.payload?.totals;

  const toggleSort = useCallback((key) => {
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: NUMERIC_KEYS.has(key) ? 'desc' : 'asc' },
    );
  }, []);

  // 筛选/排序是 O(n log n) 且结果驱动整表重渲染：用 deferred value 让输入框
  // 保持跟手，重活在低优先级渲染里做（大数据量时按键不再一卡一卡）。
  const deferredQuery = useDeferredValue(query);
  const deferredSort = useDeferredValue(sort);
  const rows = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase();
    const filtered = needle
      ? sessions.filter((s) =>
          `${s.title} ${s.directory} ${modelLabel(s)}`
            .toLowerCase()
            .includes(needle),
        )
      : sessions;
    const accessor = ACCESSORS[deferredSort.key] || ACCESSORS.updated;
    return [...filtered].sort((a, b) => {
      const av = accessor(a);
      const bv = accessor(b);
      const cmp =
        typeof av === 'string' || typeof bv === 'string'
          ? String(av).localeCompare(String(bv))
          : Number(av) - Number(bv);
      return deferredSort.dir === 'asc' ? cmp : -cmp;
    });
  }, [sessions, deferredQuery, deferredSort]);

  const filteredTotals = useMemo(() => {
    const acc = {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    };
    for (const s of rows) {
      acc.input += s.tokens.input;
      acc.output += s.tokens.output;
      acc.reasoning += s.tokens.reasoning;
      acc.cacheRead += s.tokens.cacheRead;
      acc.cacheWrite += s.tokens.cacheWrite;
      acc.cost += s.cost;
    }
    return acc;
  }, [rows]);

  const cellValue = (row, key) => {
    switch (key) {
      case 'title':
        return (
          <div className="min-w-0">
            <div
              className="truncate text-[var(--text-primary)]"
              title={row.title}
            >
              {row.title || '(无标题)'}
            </div>
            {row.directory ? (
              <div
                className="truncate font-mono text-label-sm text-[var(--text-tertiary)]"
                title={row.directory}
              >
                {row.directory}
              </div>
            ) : null}
          </div>
        );
      case 'model':
        return (
          <span
            className="block truncate text-[var(--text-secondary)]"
            title={modelLabel(row)}
          >
            {modelId(row) || '—'}
          </span>
        );
      case 'input':
        return fmtTok(row.tokens.input);
      case 'output':
        return fmtTok(row.tokens.output);
      case 'reasoning':
        return fmtTok(row.tokens.reasoning);
      case 'cacheRead':
        return fmtTok(row.tokens.cacheRead);
      case 'cacheWrite':
        return fmtTok(row.tokens.cacheWrite);
      case 'cost':
        return fmtUsd(row.cost);
      case 'updated':
        return fmtTime(row.updated);
      default:
        return '—';
    }
  };

  const footerText = (key) => {
    switch (key) {
      case 'title':
        return '合计（当前筛选）';
      case 'input':
        return fmtTok(filteredTotals.input);
      case 'output':
        return fmtTok(filteredTotals.output);
      case 'reasoning':
        return fmtTok(filteredTotals.reasoning);
      case 'cacheRead':
        return fmtTok(filteredTotals.cacheRead);
      case 'cacheWrite':
        return fmtTok(filteredTotals.cacheWrite);
      case 'cost':
        return fmtUsd(filteredTotals.cost);
      default:
        return '';
    }
  };

  return (
    <div data-page="opencode-usage" className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-headline-lg font-bold tracking-tight text-[var(--text-primary)]">
          OpenCode 用量
          <span className="ml-2 align-middle text-label-md font-normal text-[var(--text-tertiary)]">
            本机 OpenCode 会话 token
            {lastSync ? ` · 刷新于 ${lastSync}` : ''}
          </span>
        </h1>
        <button
          type="button"
          onClick={() => load(true)}
          disabled={refreshing || state.loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-card)] px-3 py-1.5 text-label-md font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
        >
          <RefreshCw
            className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')}
          />
          {refreshing ? '读取中' : '刷新'}
        </button>
      </header>

      {state.loading && !state.payload ? (
        <p className="text-body-lg text-[var(--text-secondary)]">加载中…</p>
      ) : null}

      {state.error ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3.5 text-body-md leading-relaxed text-amber-200">
          {state.error}
          {state.payload ? '（下面显示的是上次成功读取的数据）' : ''}
        </div>
      ) : null}

      {totals ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
            <InfoCell label="会话数" value={totals.sessions} />
            <InfoCell label="输入 token" value={fmtTok(totals.tokens.input)} />
            <InfoCell label="输出 token" value={fmtTok(totals.tokens.output)} />
            <InfoCell
              label="推理 token"
              value={fmtTok(totals.tokens.reasoning)}
            />
            <InfoCell
              label="缓存读"
              value={fmtTok(totals.tokens.cacheRead)}
              title="命中的缓存输入 token"
            />
            <InfoCell
              label="缓存写"
              value={fmtTok(totals.tokens.cacheWrite)}
              title="写入缓存的 token"
            />
            <InfoCell
              label="总花费"
              value={fmtUsd(totals.cost)}
              title="模型侧折算（美元）"
            />
          </div>

          <section className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-3 px-1">
              <h2 className="text-label-md font-semibold tracking-wide text-[var(--text-secondary)]">
                对话明细
                <span className="ml-2 font-normal text-[var(--text-tertiary)]">
                  {rows.length}
                  {rows.length !== sessions.length
                    ? ` / ${sessions.length}`
                    : ''}{' '}
                  个会话
                </span>
              </h2>
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="按标题 / 目录 / 模型筛选…"
                className="w-full sm:w-64"
              />
            </div>

            <div className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--surface-card)]">
              <div className="overflow-x-auto">
                <Table className="table-fixed">
                  <TableHeader className="sticky top-0 z-10">
                    <TableRow className="hover:bg-transparent">
                      {COLUMNS.map((col) => (
                        <SortableTableHead
                          key={col.key}
                          direction={sort.key === col.key ? sort.dir : null}
                          onClick={() => toggleSort(col.key)}
                          className={cn(
                            col.align === 'right' && 'text-right',
                            col.className,
                          )}
                        >
                          {col.label}
                        </SortableTableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((row) => (
                      <TableRow key={row.id}>
                        {COLUMNS.map((col) => (
                          <TableCell
                            key={col.key}
                            className={cn(
                              col.align === 'right' &&
                                'px-2 text-right tabular-nums whitespace-nowrap',
                              col.className,
                            )}
                          >
                            {cellValue(row, col.key)}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                    {rows.length === 0 ? (
                      <TableRow>
                        <TableCell
                          colSpan={COLUMNS.length}
                          className="py-6 text-center text-[var(--text-secondary)]"
                        >
                          {sessions.length === 0
                            ? '暂无会话数据'
                            : '没有匹配的会话'}
                        </TableCell>
                      </TableRow>
                    ) : null}
                  </TableBody>
                  {rows.length > 0 ? (
                    <tfoot>
                      <TableRow className="border-t border-[var(--border)] hover:bg-transparent">
                        {COLUMNS.map((col) => (
                          <TableCell
                            key={col.key}
                            className={cn(
                              'text-[var(--text-secondary)]',
                              col.key === 'title' && 'truncate',
                              col.align === 'right' &&
                                'px-2 text-right tabular-nums whitespace-nowrap',
                              col.className,
                            )}
                          >
                            {footerText(col.key)}
                          </TableCell>
                        ))}
                      </TableRow>
                    </tfoot>
                  ) : null}
                </Table>
              </div>
            </div>

            <p className="px-1 text-body-sm text-[var(--text-tertiary)]">
              Token
              合计（输入+输出+推理）不含缓存读写；缓存读/写单列。花费为模型侧折算（美元）。
              {state.payload?.truncated
                ? ' 会话数超过单次读取上限，仅显示最近的一部分。'
                : ''}
            </p>
          </section>
        </>
      ) : null}
    </div>
  );
}
