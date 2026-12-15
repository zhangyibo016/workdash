'use client';

import { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import useSWR from 'swr';
import { ArrowLeft, CheckCheck, ExternalLink, Inbox } from 'lucide-react';
import { fetchJson } from '@/lib/fetcher';
import { cn } from '@/lib/utils';
import { messageTypeLabel, messageLink } from '@/lib/yungu/messages';
import { EmptyState, ErrorState } from '@/components/ui/EmptyState';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/Toast';

const KEY = '/api/yungu/messages';

function formatTime(value) {
  if (!value) return '';
  // The platform sends 'YYYY-MM-DD HH:mm:ss' in local time; replace the space
  // so engines that reject the space form still parse it.
  const date = new Date(String(value).replace(' ', 'T'));
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Unread station messages. There is no archive: the product rule is
 * "已读后彻底抹除", so every action that reads a message also removes it. That is
 * why both "查看" and "忽略" go through the same `mark` call — the only
 * difference is whether we then follow the deep link.
 *
 * Counts come from the collector snapshot, so this page is not live — it shows
 * whatever the last 10-minute collection wrote, which is fine for 站内信.
 */
export default function MessagesPage() {
  const router = useRouter();
  const toast = useToast();
  const { data, error, isLoading, mutate } = useSWR(KEY, fetchJson, {
    refreshInterval: 60_000,
    revalidateOnFocus: true,
  });
  const [pending, setPending] = useState(null);

  const entries = useMemo(
    () => (Array.isArray(data?.entries) ? data.entries : []),
    [data],
  );

  const mark = useCallback(
    async (payload, pendingKey) => {
      setPending(pendingKey);
      try {
        const result = await fetchJson(KEY, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        await mutate(result, { revalidate: false });
        return true;
      } catch (markError) {
        toast.error({
          title: '标记已读失败',
          description: markError.message || '请稍后重试',
        });
        return false;
      } finally {
        setPending(null);
      }
    },
    [mutate, toast],
  );

  const openMessage = useCallback(
    async (message) => {
      if (pending) return;
      const link = messageLink(message);
      const ok = await mark({ ids: [message.messageId] }, message.messageId);
      if (!ok || !link) return;
      if (link.external) {
        window.open(link.href, '_blank', 'noopener,noreferrer');
      } else {
        router.push(link.href);
      }
    },
    [mark, pending, router],
  );

  const dismiss = useCallback(
    (message) => mark({ ids: [message.messageId] }, message.messageId),
    [mark],
  );

  const markAll = useCallback(() => mark({ all: true }, 'all'), [mark]);

  const busy = pending !== null;

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6">
      <Link
        href="/yungu"
        className="mb-4 inline-flex items-center gap-1.5 text-sm font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
      >
        <ArrowLeft size={16} />
        返回
      </Link>
      <div className="mb-5 flex items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)]">
            未读消息
          </h1>
          {entries.length > 0 && (
            <p className="mt-1 text-sm text-[var(--text-secondary)]">
              {entries.length} 条待处理，读后即从列表移除
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={markAll}
          disabled={busy || entries.length === 0}
          className={cn(
            'inline-flex shrink-0 items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium transition-colors',
            'border-[color:color-mix(in_srgb,var(--outline)_22%,transparent)] text-[var(--text-primary)]',
            'hover:bg-[var(--surface-container-high)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]',
            'disabled:cursor-not-allowed disabled:opacity-40',
          )}
        >
          <CheckCheck size={16} />
          {pending === 'all' ? '处理中…' : '全部已读'}
        </button>
      </div>

      {isLoading && entries.length === 0 && (
        <div className="space-y-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-24 w-full" />
          ))}
        </div>
      )}

      {error && entries.length === 0 && !isLoading && (
        <ErrorState
          title="消息加载失败"
          description={error.message || '请稍后重试'}
          onRetry={() => mutate()}
        />
      )}

      {!isLoading && !error && entries.length === 0 && (
        <EmptyState
          icon={Inbox}
          title="没有未读消息"
          description="老师发布了新通知或作业有更新时，会出现在这里。"
        />
      )}

      <div className="space-y-3">
        {entries.map((message) => {
          const link = messageLink(message);
          const isPending = pending === message.messageId;
          return (
            <div
              key={message.id}
              role={link ? 'button' : undefined}
              tabIndex={link ? 0 : undefined}
              onClick={() => link && openMessage(message)}
              onKeyDown={(event) => {
                if (!link) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  openMessage(message);
                }
              }}
              className={cn(
                'animate-rise-in rounded-xl border bg-[var(--surface-card)] p-4 transition-colors',
                'border-[color:color-mix(in_srgb,var(--outline)_15%,transparent)]',
                link &&
                  'cursor-pointer hover:border-[color:color-mix(in_srgb,var(--accent)_45%,transparent)] hover:bg-[var(--surface-container-high)]',
                isPending && 'opacity-50',
              )}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-[var(--accent-muted)] px-2 py-0.5 text-[0.6875rem] font-semibold text-[var(--accent)]">
                      {messageTypeLabel(message.messageType)}
                    </span>
                    {message.sendTime && (
                      <span className="text-xs tabular-nums text-[var(--text-tertiary)]">
                        {formatTime(message.sendTime)}
                      </span>
                    )}
                  </div>
                  <p className="mt-2 text-sm font-semibold text-[var(--text-primary)]">
                    {message.title || messageTypeLabel(message.messageType)}
                  </p>
                  {message.content && (
                    <p className="mt-1 line-clamp-2 text-sm text-[var(--text-secondary)]">
                      {message.content}
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-tertiary)]">
                    {message.senderName && <span>{message.senderName}</span>}
                    {link && (
                      <span className="inline-flex items-center gap-1 text-[var(--accent)]">
                        {link.external ? '打开链接' : '查看作业'}
                        <ExternalLink size={12} />
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    dismiss(message);
                  }}
                  disabled={busy}
                  title="标为已读并移除"
                  aria-label="标为已读并移除"
                  className={cn(
                    'shrink-0 rounded-lg p-2 text-[var(--text-tertiary)] transition-colors',
                    'hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]',
                    'disabled:cursor-not-allowed disabled:opacity-40',
                  )}
                >
                  <CheckCheck size={16} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
