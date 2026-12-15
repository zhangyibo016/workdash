'use client';

import React, { useSyncExternalStore } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  subscribeUpload,
  getUploadState,
  getServerUploadState,
  dismissUploadToast,
} from './uploadStore';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

/**
 * Global meeting-upload indicator. Rendered in the root layout so a transfer
 * started on /meetings stays visible (and keeps running) while the user moves
 * to any other page. Hidden on /meetings itself, where the uploader shows the
 * same live progress inline.
 */
export default function UploadProgressToast() {
  const state = useSyncExternalStore(
    subscribeUpload,
    getUploadState,
    getServerUploadState,
  );
  const pathname = usePathname();

  if (pathname === '/meetings') return null;
  if (state.status === 'idle') return null;
  // Terminal states auto-hide after 10s (see uploadStore); this flag also lets
  // the user close the toast immediately without discarding the transfer.
  if (state.toastDismissed) return null;

  const active =
    state.status === 'uploading' || state.status === 'finalizing';
  const done = state.status === 'done';

  let title;
  if (active) title = '会议录音上传中';
  else if (done) title = '上传完成，正在转写';
  else if (state.status === 'interrupted') title = '上次上传未完成';
  else title = '上传出错';

  return (
    <div className="fixed bottom-4 right-4 z-50 w-80 max-w-[calc(100vw-2rem)] rounded-lg border border-[var(--outline)] bg-[var(--surface-container)] p-3 shadow-lg">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            {title}
          </div>
          <div className="truncate text-[0.7rem] text-[var(--text-secondary)]">
            {state.fileName || '会议录音'}
          </div>
        </div>
        <Link
          href="/meetings"
          className="shrink-0 text-[0.7rem] text-[var(--primary)] hover:underline"
        >
          查看
        </Link>
        <button
          type="button"
          onClick={() => dismissUploadToast()}
          className="shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          aria-label="关闭"
        >
          ×
        </button>
      </div>

      {state.status === 'uploading' || state.status === 'finalizing' ? (
        <div className="mt-2 space-y-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
            <div
              className="h-full rounded-full bg-blue-600 transition-all duration-200"
              style={{ width: `${state.percent}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[0.68rem] text-[var(--text-muted)]">
            <span>
              {state.percent}% · {formatBytes(state.loaded)} /{' '}
              {formatBytes(state.total)}
            </span>
            <span>
              {formatBytes(state.speedBytesPerSec)}/s
            </span>
          </div>
        </div>
      ) : null}

      {state.status === 'done' ? (
        <p className="mt-1 text-[0.68rem] text-[var(--text-muted)]">
          上传已完成，转写和摘要会在服务器继续处理，可以离开此页。
        </p>
      ) : null}

      {state.error ? (
        <p className="mt-1 text-[0.68rem] text-[var(--error)]">
          {state.error}
        </p>
      ) : null}
    </div>
  );
}
