'use client';

import Link from 'next/link';
import { Bell } from 'lucide-react';
import useSWR from 'swr';
import { fetchJson } from '@/lib/fetcher';
import { cn } from '@/lib/utils';

/**
 * Header entry point for unread station messages. The count comes from the
 * collector snapshot (`/api/yungu/messages`), so it only moves every ~10
 * minutes during the collection window — that is intentional, it is not a live
 * websocket feed.
 */
export default function MessageBell({ className }) {
  const { data } = useSWR('/api/yungu/messages', fetchJson, {
    refreshInterval: 60_000,
    revalidateOnFocus: true,
  });
  const count = Array.isArray(data?.entries) ? data.entries.length : 0;

  return (
    <Link
      href="/yungu/messages"
      title={count > 0 ? `${count} 条未读消息` : '消息'}
      aria-label={count > 0 ? `${count} 条未读消息` : '消息'}
      className={cn(
        'relative inline-flex h-9 w-9 items-center justify-center rounded-lg',
        'text-[var(--text-secondary)] transition-colors',
        'hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]',
        className,
      )}
    >
      <Bell size={18} />
      {count > 0 && (
        <span
          className={cn(
            'absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center',
            'rounded-full bg-[var(--error)] px-1 text-[0.625rem] font-bold leading-none',
            'text-[var(--on-error)]',
          )}
        >
          {count > 99 ? '99+' : count}
        </span>
      )}
    </Link>
  );
}
