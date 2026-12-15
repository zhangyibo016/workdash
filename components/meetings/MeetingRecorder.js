'use client';

import React, { useEffect, useState, useSyncExternalStore } from 'react';
import {
  AudioLines,
  AlertTriangle,
  Mic,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Square,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { formatDuration } from '@/lib/meetings/recording';
import {
  clearRecordingError,
  discardRecording,
  getRecordingState,
  getServerRecordingState,
  pauseRecording,
  refreshRecordingHint,
  resumeRecording,
  setRecordingAttendees,
  setRecordingAttendeesConfirmed,
  setRecordingParticipants,
  setRecordingSubject,
  setRecordingTopicHint,
  setRecordingCalendarEvent,
  startRecording,
  stopRecording,
  submitRecording,
  subscribeRecording,
} from './recordingStore';
import {
  getServerUploadState,
  getUploadState,
  subscribeUpload,
} from './uploadStore';
import CalendarContextCard from './CalendarContextCard';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function microphoneSupported() {
  return Boolean(
    typeof navigator !== 'undefined' &&
    navigator.mediaDevices?.getUserMedia &&
    typeof window !== 'undefined' &&
    typeof window.MediaRecorder !== 'undefined',
  );
}

function timetableNote(hint) {
  if (!hint) return null;
  if (hint.courseName) {
    const time = hint.start ? `${hint.start}–${hint.end || '?'}` : '';
    const place = hint.location ? ` · ${hint.location}` : '';
    const timing = time ? ` · ${time}${place}` : '';
    if (!hint.matched) {
      return `课表科目「${hint.courseName}」不在科目列表里，请手动选择（可写入 meetings/subject-map.json 建立映射）。`;
    }
    return `课表：${hint.courseName}${timing}`;
  }
  if (hint.reason === 'no-schedule-data') {
    return '课表快照没有覆盖这个时间，请手动选择科目。';
  }
  if (hint.reason === 'no-class-today') return '今天课表没有排课。';
  if (hint.reason === 'before-class') {
    return hint.next?.name
      ? `录音开始时还没上课，下一节是 ${hint.next.name}。`
      : '录音开始时还没上课。';
  }
  if (hint.reason === 'after-class') return '录音开始时今天的课已经结束。';
  return null;
}

export default function MeetingRecorder({ onJobCreated }) {
  const state = useSyncExternalStore(
    subscribeRecording,
    getRecordingState,
    getServerRecordingState,
  );
  const uploadState = useSyncExternalStore(
    subscribeUpload,
    getUploadState,
    getServerUploadState,
  );

  const [subjects, setSubjects] = useState([]);
  const [chunkConfig, setChunkConfig] = useState(null);
  const [supported, setSupported] = useState(false);

  useEffect(() => {
    setSupported(microphoneSupported());
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/meetings/subjects')
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled) {
          setSubjects(Array.isArray(data.subjects) ? data.subjects : []);
        }
      })
      .catch(() => {
        if (!cancelled) setSubjects([]);
      });
    fetch('/api/meetings/uploads/config')
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled) setChunkConfig(data);
      })
      .catch(() => {
        if (!cancelled) setChunkConfig(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (state.phase === 'idle') refreshRecordingHint();
  }, [state.phase]);

  const {
    phase,
    elapsedMs,
    level,
    recorded,
    subject,
    hint,
    error,
    notice,
    canPause,
    uploadedBytes,
    uploadError,
  } = state;

  const busy = phase === 'uploading';
  const recording = phase === 'recording' || phase === 'paused';
  const hintText = timetableNote(hint);

  return (
    <div
      id="meeting-recorder"
      className="scroll-mt-4 rounded-lg border border-dashed border-[var(--outline)] bg-[var(--surface-container-low)] p-4"
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 rounded-md bg-[var(--surface-container-highest)] p-2">
            <AudioLines size={18} className="text-[var(--text-secondary)]" />
          </div>
          <div className="flex-1">
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              课堂录音
            </div>
            <p className="text-xs text-[var(--text-secondary)]">
              直接录下这一节课，停止后按课表自动选科目，确认即开始转写。
            </p>
          </div>
        </div>

        {!supported && (
          <div className="flex items-start gap-2 rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-3 py-2 text-xs text-[var(--text-secondary)]">
            <AlertTriangle
              size={14}
              className="mt-0.5 shrink-0 text-[var(--warning)]"
            />
            <span>
              当前浏览器或访问方式不支持录音（需要 HTTPS 和
              MediaRecorder），请使用下方的音频文件上传。
            </span>
          </div>
        )}

        {(phase === 'idle' || phase === 'error') && (
          <>
            {hintText && (
              <p className="text-[0.72rem] text-[var(--text-muted)]">
                {hintText}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                onClick={startRecording}
                disabled={!supported || busy}
                className="h-9 text-xs"
              >
                <span className="mr-0.5 inline-block h-2.5 w-2.5 rounded-full bg-red-500" />
                开始录音
              </Button>
              {notice && (
                <span className="text-[0.72rem] text-[var(--text-secondary)]">
                  {notice}
                </span>
              )}
            </div>
          </>
        )}

        {(phase === 'requesting' || phase === 'processing') && (
          <p className="text-xs text-[var(--text-secondary)]">
            {phase === 'requesting' ? '正在打开麦克风…' : '正在整理录音…'}
          </p>
        )}

        {recording && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-block h-2.5 w-2.5 rounded-full ${
                  phase === 'recording'
                    ? 'animate-pulse bg-red-500'
                    : 'bg-[var(--text-muted)]'
                }`}
              />
              <span className="text-sm font-semibold tabular-nums text-[var(--text-primary)]">
                {formatDuration(elapsedMs)}
              </span>
              <span className="text-xs text-[var(--text-secondary)]">
                {phase === 'recording' ? '录音中' : '已暂停'}
              </span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
              <div
                className="h-full rounded-full bg-red-500 transition-[width] duration-100"
                style={{ width: `${Math.round(level * 100)}%` }}
              />
            </div>
            <p className="text-[0.72rem] text-[var(--text-muted)]">
              切到其他页面录音会继续；请尽量保持浏览器在前台、屏幕常亮。
            </p>
            {uploadedBytes > 0 && (
              <p className="text-[0.72rem] text-[var(--text-muted)]">
                已上传 {formatBytes(uploadedBytes)}，对应本地分片已释放。
              </p>
            )}
            {uploadError && (
              <p className="text-[0.72rem] text-[var(--warning)]">
                边录边传暂时中断，录音仍在本地继续，会自动重试。
              </p>
            )}
            {hintText && (
              <p className="text-[0.72rem] text-[var(--text-muted)]">
                {hintText}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {phase === 'recording' && canPause ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={pauseRecording}
                  className="h-8 text-xs"
                >
                  <Pause size={14} />
                  暂停
                </Button>
              ) : null}
              {phase === 'paused' && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={resumeRecording}
                  className="h-8 text-xs"
                >
                  <Play size={14} />
                  继续
                </Button>
              )}
              <Button
                type="button"
                variant="destructive"
                onClick={() => stopRecording()}
                className="h-8 text-xs"
              >
                <Square size={13} />
                停止
              </Button>
            </div>
          </div>
        )}

        {phase === 'preview' && recorded && (
          <div className="space-y-4">
            <div className="space-y-2">
              {recorded.takes.map((take, index) => (
                <div key={index} className="space-y-1">
                  {recorded.takes.length > 1 && (
                    <div className="text-[0.68rem] text-[var(--text-muted)]">
                      第 {index + 1} 段 · {formatDuration(take.durationMs)}
                    </div>
                  )}
                  <audio controls src={take.url} className="h-9 w-full" />
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.72rem] text-[var(--text-muted)]">
              <span className="tabular-nums">
                总时长 {formatDuration(recorded.durationMs)}
              </span>
              <span>{formatBytes(recorded.size)}</span>
              {recorded.takes.length > 1 && (
                <span>{recorded.takes.length} 段，按顺序合并转写</span>
              )}
              {recorded.remote && <span>已边录边传，音频在服务器</span>}
            </div>

            <CalendarContextCard
              at={recorded.startedAt}
              durationMs={recorded.durationMs}
              disabled={busy}
              onApply={({ title, attendees, event }) => {
                setRecordingAttendees(attendees);
                setRecordingAttendeesConfirmed(true);
                setRecordingParticipants(attendees.join('、'));
                if (title) setRecordingTopicHint(title);
                if (event) setRecordingCalendarEvent(event);
              }}
              onClear={() => {
                setRecordingAttendees([]);
                setRecordingAttendeesConfirmed(false);
                setRecordingParticipants('');
                setRecordingTopicHint('');
                setRecordingCalendarEvent(null);
              }}
            />

            <div className="space-y-2">
              <label className="text-xs font-medium text-[var(--text-primary)]">
                会议标题（可选）
              </label>
              <input
                type="text"
                value={state.topicHint || ''}
                onChange={(event) => setRecordingTopicHint(event.target.value)}
                placeholder="默认使用匹配到的日程标题，其次用转写主题"
                disabled={busy}
                className="w-full rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--primary)]"
              />
              <p className="text-[0.68rem] text-[var(--text-muted)]">
                匹配到日程时自动填入；可直接修改，手填优先。
              </p>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-medium text-[var(--text-primary)]">
                科目
              </label>
              <select
                value={subject}
                onChange={(event) => setRecordingSubject(event.target.value)}
                disabled={busy}
                className="w-full rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--primary)]"
              >
                <option value="">-- 普通会议（不归档到科目） --</option>
                {subjects.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
              {hintText && (
                <p className="text-[0.68rem] text-[var(--text-muted)]">
                  {hintText}
                </p>
              )}
              {subject && (
                <p className="text-[0.68rem] text-[var(--text-muted)]">
                  笔记会保存到 Class Summary / {subject}；同一天的
                  recording-share 任务会自动提交。
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              {!recorded.remote && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => startRecording({ append: true })}
                  disabled={busy}
                  className="h-8 text-xs"
                >
                  <Plus size={14} />
                  继续录一段
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                onClick={discardRecording}
                disabled={busy}
                className="h-8 text-xs"
              >
                <RotateCcw size={14} />
                重新录制
              </Button>
              <Button
                type="button"
                onClick={() => submitRecording({ chunkConfig, onJobCreated })}
                disabled={busy}
                className="h-8 text-xs"
              >
                <Mic size={14} />
                生成笔记
              </Button>
            </div>
          </div>
        )}

        {phase === 'uploading' &&
          (recorded?.remote ? (
            <p className="text-xs text-[var(--text-secondary)]">
              正在提交并开始转写…
            </p>
          ) : (
            <div className="space-y-1.5">
              <div className="h-2 overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
                <div
                  className="h-full rounded-full bg-blue-600 transition-all duration-200"
                  style={{ width: `${uploadState.percent || 0}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[0.72rem] text-[var(--text-muted)]">
                <span>
                  {uploadState.percent || 0}% ·{' '}
                  {formatBytes(uploadState.loaded || 0)} /{' '}
                  {formatBytes(uploadState.total || recorded?.size || 0)}
                  {uploadState.label ? ` · ${uploadState.label}` : ''}
                </span>
                <span>Uploading...</span>
              </div>
            </div>
          ))}

        {notice && phase !== 'idle' && (
          <p className="text-[0.72rem] text-[var(--warning)]">{notice}</p>
        )}

        {error && (
          <div className="flex items-start gap-2 rounded-md border border-[var(--error)]/40 bg-[var(--error)]/5 px-3 py-2 text-xs text-[var(--error)]">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span className="flex-1">{error}</span>
            <button
              type="button"
              onClick={clearRecordingError}
              className="shrink-0 text-[0.68rem] underline"
            >
              关闭
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
