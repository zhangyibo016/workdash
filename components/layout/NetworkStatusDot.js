'use client';

import { useState, useRef, useEffect } from 'react';
import { useNetworkStatus } from '@/hooks/useNetworkStatus';
import { cn } from '@/lib/utils';

/**
 * 在线状态指示点。显示在 Header 日期右边。
 * - 只展示一个彩色圆点，不显示文字
 * - 点击弹出浮层显示具体状态
 */
export default function NetworkStatusDot() {
  const { isOnline } = useNetworkStatus();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    function handleClickOutside(e) {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    }
    if (open) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [open]);

  return (
    <span ref={ref} className="relative inline-flex items-center">
      <button
        type="button"
        className="inline-flex h-5 w-5 items-center justify-center rounded-full hover:bg-[var(--surface-container-high)]"
        onClick={() => setOpen(!open)}
        aria-label={isOnline ? 'Online' : 'Offline'}
        title={isOnline ? 'Online' : 'Offline'}
      >
        <span
          className={cn(
            'h-2 w-2 rounded-full',
            isOnline
              ? 'bg-[var(--success,var(--accent))]'
              : 'bg-[var(--error)]',
          )}
        />
      </button>
      {open ? (
        <div className="absolute right-0 top-full z-50 mt-2 w-40 rounded-xl border border-[var(--border)] bg-[var(--surface-card)] px-3 py-2 shadow-lg backdrop-blur-xl">
          <div className="flex items-center gap-2 text-xs">
            <span
              className={cn(
                'h-2 w-2 rounded-full',
                isOnline
                  ? 'bg-[var(--success,var(--accent))]'
                  : 'bg-[var(--error)]',
              )}
            />
            <span className="font-medium text-[var(--text-primary)]">
              {isOnline ? 'Online' : 'Offline'}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            {isOnline
              ? 'Network connected'
              : 'Reconnecting…'}
          </p>
        </div>
      ) : null}
    </span>
  );
}