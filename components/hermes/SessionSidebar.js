'use client';

import { memo, useCallback, useMemo } from 'react';
import { Pencil, Pin, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Badge } from '@/components/ui/badge';
import { useToast } from '@/components/ui/Toast';
import { orderSessionsByPin } from '@/lib/hermes/sessionOrder';
import { cn } from '@/lib/utils';
import { isImeComposing } from '@/lib/ime';

function sessionTitle(session) {
  return (
    session.title ||
    session.preview ||
    session.id ||
    'Untitled session'
  );
}

function formatWhen(value) {
  if (!value) return '';
  try {
    // REST 行给的是秒级 epoch（1797299626 → 2026-12-15）；秒被当毫秒曾让
    // 所有会话显示成 1970 年 1 月。1e11 ms ≈ 1973-03，秒级时间戳必然小于它。
    const ms = typeof value === 'number' && value < 1e11 ? value * 1000 : value;
    return new Date(ms).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

/**
 * One sidebar row.
 *
 * Memoized on its own so a chat commit (a streamed token, a usage tick, the
 * activity dock) no longer re-renders every row: only the two rows whose
 * `active` flag changed do any work. `toLocaleString` stays inside the row so
 * it runs once per row instead of once per row per parent render.
 */
const SessionRow = memo(function SessionRow({
  session,
  active,
  pinned,
  searching,
  onSelect,
  onRename,
  onDelete,
}) {
  const id = session.id || session.session_id;
  const title = sessionTitle(session);
  const when = useMemo(
    () => formatWhen(session.last_active || session.started_at),
    [session.last_active, session.started_at],
  );
  const showPinned = !searching && pinned;

  return (
    <li
      // Offscreen rows skip layout/paint entirely; the estimate only affects
      // the scrollbar's total height, and rows re-measure as they come into view.
      style={{ contentVisibility: 'auto', containIntrinsicSize: '56px' }}
    >
      <div
        className={cn(
          'group flex min-h-[3.25rem] items-start gap-1 rounded-lg px-2 py-2.5 transition',
          active
            ? 'bg-[var(--surface-container-high)] text-[var(--accent)]'
            : 'hover:bg-[var(--surface-container-high)]',
        )}
      >
        <button
          type="button"
          className="min-w-0 flex-1 text-left"
          onClick={() => onSelect?.(id)}
        >
          <div className="flex items-start gap-1.5">
            {active ? (
              <span className="mt-0.5 shrink-0 font-mono text-xs leading-snug text-[var(--accent)]">
                ›
              </span>
            ) : null}
            <div
              className={cn(
                'line-clamp-2 break-words text-sm font-medium leading-snug',
                !active && 'pl-[1.125rem]',
              )}
            >
              {title}
            </div>
          </div>
          <div className="mt-1 flex items-center gap-2 pl-[1.125rem] font-mono text-[10px] text-[var(--text-muted)]">
            <span>{when}</span>
            {showPinned ? (
              <Pin size={11} className="shrink-0 fill-current text-[var(--accent)]" />
            ) : null}
            {session.is_active ? (
              <Badge variant="status-doing" className="text-[10px]">
                live
              </Badge>
            ) : null}
          </div>
        </button>
        <div className="flex shrink-0 self-start opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8"
            title="Rename"
            onClick={() => {
              const next = window.prompt('Rename session', title);
              if (next != null && next.trim()) onRename?.(id, next.trim());
            }}
          >
            <Pencil size={14} />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8 text-[var(--error)]"
            title="Delete"
            onClick={() => {
              if (window.confirm('Delete this session?')) {
                onDelete?.(id);
              }
            }}
          >
            <Trash2 size={14} />
          </Button>
        </div>
      </div>
    </li>
  );
});

function SessionSidebar({
  sessions,
  loading,
  error,
  activeId,
  query,
  onQueryChange,
  onSearch,
  onNew,
  onSelect,
  onRename,
  onDelete,
  pinnedIds,
  searching,
  className,
  style,
}) {
  const toast = useToast();
  const handleDelete = useCallback(
    (id) => {
      Promise.resolve(onDelete?.(id)).catch((err) => {
        toast.error({
          title: '删除会话失败',
          description: err?.message || String(err),
        });
      });
    },
    [onDelete, toast],
  );
  const handleRename = useCallback(
    (id, title) => {
      Promise.resolve(onRename?.(id, title)).catch((err) => {
        toast.error({
          title: '重命名失败',
          description: err?.message || String(err),
        });
      });
    },
    [onRename, toast],
  );
  // Pins only affect the default recent view; search results stay ranked by
  // the server.
  const orderedSessions = useMemo(
    () => (searching ? sessions : orderSessionsByPin(sessions, pinnedIds)),
    [searching, sessions, pinnedIds],
  );
  return (
    <aside
      style={style}
      className={cn(
        'flex min-h-0 min-w-0 flex-col',
        className,
      )}
    >
      <div className="flex items-center gap-2 border-b border-[var(--border)] p-3">
        <div className="relative flex-1">
          <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 font-mono text-xs text-[var(--accent)]">
            /
          </span>
          <Input
            value={query}
            onChange={(event) => onQueryChange?.(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !isImeComposing(event)) onSearch?.(event.target.value);
            }}
            placeholder="grep sessions"
            className="pl-7 font-mono text-xs"
          />
        </div>
        <Button
          size="icon"
          className="shrink-0"
          onClick={onNew}
          aria-label="New chat"
          title="New chat"
        >
          <Plus size={18} />
        </Button>
      </div>
      <ScrollArea className="flex-1">
        <ul className="space-y-1 p-2">
          {/* 只有列表完全空着才显示 loading 行：快照已渲染时刷新在后台
          静默进行，不需要在列表头上长期挂着 "Loading sessions…"。 */}
          {loading && orderedSessions.length === 0 ? (
            <li className="px-3 py-2 text-xs text-[var(--text-muted)]">
              Loading sessions…
            </li>
          ) : null}
          {error ? (
            <li className="px-3 py-2 text-xs text-[var(--error)]">{error}</li>
          ) : null}
          {!loading && !error && orderedSessions.length === 0 ? (
            <li className="px-3 py-2 text-xs text-[var(--text-muted)]">
              No sessions yet
            </li>
          ) : null}
          {orderedSessions.map((session) => {
            const id = session.id || session.session_id;
            const active =
              activeId &&
              (activeId === id || activeId === session.stored_session_id);
            return (
              <SessionRow
                key={id}
                session={session}
                active={Boolean(active)}
                pinned={Boolean(!searching && pinnedIds?.includes(id))}
                searching={searching}
                onSelect={onSelect}
                onRename={handleRename}
                onDelete={handleDelete}
              />
            );
          })}
        </ul>
      </ScrollArea>
    </aside>
  );
}

// The sidebar renders 200+ rows; without memo every chat-state commit (every
// streamed token) re-rendered the whole list. Callbacks passed from
// ChatWorkspace are stable useCallbacks, so memo is effective.
export default memo(SessionSidebar);
