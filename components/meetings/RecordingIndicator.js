'use client';

import React, { useSyncExternalStore } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Pause, Play, Square, Trash2 } from 'lucide-react';
import { formatDuration } from '@/lib/meetings/recording';
import {
  discardRecording,
  getRecordingState,
  getServerRecordingState,
  pauseRecording,
  resumeRecording,
  stopRecording,
  subscribeRecording,
} from './recordingStore';

/**
 * Global class-recording indicator, rendered in the root layout.
 *
 * The recording engine is a module-level singleton, so leaving `/meetings`
 * keeps recording. This banner makes that visible (and stoppable) from any
 * page, including the elapsed time, instead of leaving a hot microphone with
 * no on-screen affordance. Hidden on `/meetings`, where the recorder card shows
 * the same live state inline.
 */
export default function RecordingIndicator() {
  const state = useSyncExternalStore(
    subscribeRecording,
    getRecordingState,
    getServerRecordingState,
  );
  const pathname = usePathname();

  if (pathname === '/meetings') return null;
  if (state.phase === 'idle' || state.phase === 'uploading') return null;

  const recording = state.phase === 'recording' || state.phase === 'paused';

  if (!recording && state.phase !== 'preview' && state.phase !== 'processing') {
    return null;
  }

  return (
    <div className="fixed bottom-20 left-4 z-50 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-[var(--outline)] bg-[var(--surface-container)] p-3 shadow-lg md:bottom-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            {recording && (
              <span
                className={`inline-block h-2 w-2 rounded-full ${
                  state.phase === 'recording'
                    ? 'animate-pulse bg-red-500'
                    : 'bg-[var(--text-muted)]'
                }`}
              />
            )}
            {state.phase === 'preview'
              ? '课堂录音待确认'
              : state.phase === 'processing'
                ? '正在整理录音…'
                : state.phase === 'paused'
                  ? '课堂录音已暂停'
                  : '课堂录音中'}
          </div>
          <div className="mt-0.5 truncate text-[0.7rem] text-[var(--text-secondary)]">
            {recording
              ? formatDuration(state.elapsedMs)
              : state.phase === 'preview'
                ? '回到 Meetings 确认科目并生成笔记'
                : '请稍候'}
          </div>
        </div>
        <Link
          href="/meetings#meeting-recorder"
          className="shrink-0 text-[0.7rem] text-[var(--primary)] hover:underline"
        >
          查看
        </Link>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {recording && state.phase === 'recording' && state.canPause ? (
          <button
            type="button"
            onClick={pauseRecording}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--outline)] px-2 text-[0.7rem] text-[var(--text-primary)] hover:bg-[var(--surface-container-high)]"
          >
            <Pause size={12} />
            暂停
          </button>
        ) : null}
        {state.phase === 'paused' ? (
          <button
            type="button"
            onClick={resumeRecording}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--outline)] px-2 text-[0.7rem] text-[var(--text-primary)] hover:bg-[var(--surface-container-high)]"
          >
            <Play size={12} />
            继续
          </button>
        ) : null}
        {recording ? (
          <button
            type="button"
            onClick={() => stopRecording()}
            className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--error)] px-2 text-[0.7rem] text-white hover:opacity-90"
          >
            <Square size={11} />
            停止
          </button>
        ) : null}
        {state.phase === 'preview' ? (
          <button
            type="button"
            onClick={discardRecording}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--outline)] px-2 text-[0.7rem] text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)]"
          >
            <Trash2 size={12} />
            丢弃
          </button>
        ) : null}
      </div>

      {recording && (
        <p className="mt-1.5 text-[0.66rem] text-[var(--text-muted)]">
          离开此页录音会继续；请保持浏览器在前台。
        </p>
      )}
      {state.error && (
        <p className="mt-1.5 text-[0.66rem] text-[var(--error)]">
          {state.error}
        </p>
      )}
    </div>
  );
}
