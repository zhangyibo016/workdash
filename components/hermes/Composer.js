'use client';

import { useRef, useState } from 'react';
import {
  AudioLines,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  SendHorizontal,
  Square,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { VOICE_MAX_SECONDS } from '@/lib/hermes/voiceRecording';
import useVoiceDictation from '@/hooks/useVoiceDictation';
import { useMediaQuery } from '@/lib/useMediaQuery';
import ModelPicker from './ModelPicker';
import { cn } from '@/lib/utils';
import { isImeComposing } from '@/lib/ime';
import { splitAttachments } from '@/lib/hermes/attachments';

const MAX_ATTACH_BYTES = 200 * 1024 * 1024;
const MAX_ATTACH_COUNT = 5;

export default function Composer({
  value,
  onChange,
  onSend,
  onStageFile,
  onStop,
  running,
  disabled,
  offline,
  statusText,
  models,
  currentModel,
  currentTier,
  pendingModel,
  modelsLoading,
  modelSwitching,
  sessionSwitching,
  onSwitchModel,
  liveVoice,
}) {
  const fileRef = useRef(null);
  // 手机输入框只有一行高，长 placeholder 会被拦腰截断；窄屏换短提示。
  const isNarrow = useMediaQuery('(max-width: 767px)');
  const dragDepth = useRef(0);
  const [files, setFiles] = useState([]);
  const [fileError, setFileError] = useState('');
  const [sendError, setSendError] = useState('');
  const [processingFiles, setProcessingFiles] = useState([]);
  const [uploadProgress, setUploadProgress] = useState({});
  const [dragActive, setDragActive] = useState(false);
  /* Files staged this session, so re-dropping the same File object does not
     upload it twice. */
  const stagedRef = useRef(new WeakSet());

  const voice = useVoiceDictation({
    offline,
    disabled,
    busy: running,
    onPartial: ({ merged }) => onChange?.(merged),
    onReset: (baseText) => onChange?.(baseText),
  });
  const { voiceState, voiceError, elapsed, micEnabled } = voice;

  const canSend =
    !disabled &&
    !offline &&
    !running &&
    voiceState !== 'recording' &&
    processingFiles.length === 0 &&
    (Boolean(value.trim()) || files.length > 0);

  function isRawAttachment(file) {
    try {
      return splitAttachments([file]).files.length > 0;
    } catch {
      return false;
    }
  }

  /* Videos / unknown binaries can be large, so start the transfer the moment
     they are dropped. The send path reuses this staged upload. */
  function startStaging(file) {
    if (!onStageFile || stagedRef.current.has(file)) return;
    stagedRef.current.add(file);
    const filename = file.name || 'attachment';
    const total = typeof file.size === 'number' ? file.size : 0;
    setUploadProgress((current) => ({
      ...current,
      [filename]: { filename, phase: 'upload', loaded: 0, total },
    }));
    Promise.resolve(
      onStageFile(file, (progress) => {
        setUploadProgress((current) => ({
          ...current,
          [progress.filename]: progress,
        }));
      }),
    )
      .then(() => {
        setUploadProgress((current) => ({
          ...current,
          [filename]: {
            ...(current[filename] || {}),
            filename,
            phase: 'ready',
            loaded: total,
            total,
          },
        }));
      })
      .catch((error) => {
        setUploadProgress((current) => ({
          ...current,
          [filename]: {
            ...(current[filename] || {}),
            filename,
            phase: 'error',
            error: error?.message || String(error),
          },
        }));
      });
  }

  function removeFile(index) {
    const file = files[index];
    setFiles((current) => current.filter((_, i) => i !== index));
    if (!file) return;
    const filename = file.name || 'attachment';
    setUploadProgress((current) => {
      if (!current[filename]) return current;
      const next = { ...current };
      delete next[filename];
      return next;
    });
  }

  async function handleSend() {
    if (!canSend) return;
    voice.freeze();
    setSendError('');
    const startedAt = Date.now();
    const pending = files.slice();
    setFiles([]);
    setFileError('');
    /* Keep any transfer that started on drop; seed the rest so the panel is
       on screen from the first frame. */
    setUploadProgress((current) => {
      const next = { ...current };
      for (const file of pending) {
        const filename = file.name || 'attachment';
        const existing = next[filename];
        if (!existing || existing.phase === 'error') {
          next[filename] = {
            filename,
            loaded: 0,
            total: typeof file.size === 'number' ? file.size : 0,
            phase: 'queued',
          };
        } else if (existing.phase === 'ready') {
          next[filename] = { ...existing, phase: 'attach' };
        }
      }
      return next;
    });
    setProcessingFiles(pending);
    let restored = false;
    try {
      await onSend?.(value, pending, (progress) => {
        setUploadProgress((current) => ({
          ...current,
          [progress.filename]: progress,
        }));
      });
    } catch (error) {
      if (error?.code === 'ATTACHMENT_ABORT') {
        setFiles(pending);
        restored = true;
        setUploadProgress((current) => {
          const next = { ...current };
          for (const file of pending) {
            const filename = file.name || 'attachment';
            if (next[filename]?.phase === 'attach') {
              next[filename] = { ...next[filename], phase: 'ready' };
            }
          }
          return next;
        });
      }
      if (error?.code !== 'ATTACHMENT_ABORT') {
        // 没有反馈的失败最糟：网关断开时点击发送像是什么都没发生。
        const message = String(error?.message || error || '').trim();
        setSendError(
          message
            ? `发送失败：${message}`
            : '发送失败，Hermes 连接可能已断开，正在重连…',
        );
      }
    } finally {
      /* A fast LAN upload can finish in a few hundred ms; keep the panel up
         long enough to read so it never looks like nothing happened. */
      if (pending.length > 0) {
        const remain = 1500 - (Date.now() - startedAt);
        if (remain > 0) {
          await new Promise((resolve) => setTimeout(resolve, remain));
        }
      }
      setProcessingFiles([]);
      if (!restored) setUploadProgress({});
    }
  }

  function onKeyDown(event) {
    if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event)) {
      event.preventDefault();
      handleSend();
    }
  }

  function attachmentsLocked() {
    return disabled || offline || voiceState === 'recording';
  }

  // Shared intake for picker, drag-and-drop, and clipboard paste.
  function acceptFiles(selected) {
    if (!selected.length) return;
    const oversized = selected.filter((file) => file.size > MAX_ATTACH_BYTES);
    if (oversized.length > 0) {
      setFileError(
        `Too large (max 200 MB): ${oversized.map((file) => file.name).join(', ')}`,
      );
    } else {
      setFileError('');
    }
    const allowed = selected.filter((file) => file.size <= MAX_ATTACH_BYTES);
    const room = Math.max(0, MAX_ATTACH_COUNT - files.length);
    const added = allowed.slice(0, room);
    if (added.length) {
      setFiles((current) => [...current, ...added]);
      added.forEach((file) => {
        if (isRawAttachment(file)) startStaging(file);
      });
    }
  }

  function handleDragEnter(event) {
    if (attachmentsLocked()) return;
    if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  }

  function handleDragOver(event) {
    if (attachmentsLocked()) return;
    // Required for the drop target to accept the drag.
    event.preventDefault();
  }

  function handleDragLeave(event) {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  }

  function handleDrop(event) {
    dragDepth.current = 0;
    setDragActive(false);
    if (attachmentsLocked()) return;
    const dropped = Array.from(event.dataTransfer?.files || []);
    if (!dropped.length) return;
    event.preventDefault();
    acceptFiles(dropped);
  }

  function handlePaste(event) {
    if (attachmentsLocked()) return;
    const pasted = Array.from(event.clipboardData?.files || []);
    if (!pasted.length) return;
    event.preventDefault();
    acceptFiles(pasted);
  }

  function handleDraftChange(nextValue) {
    if (sendError) setSendError('');
    if (voice.isLive() && nextValue !== voice.getLastApplied()) {
      // User edited away from the latest ASR hypothesis — stop overwriting.
      voice.freeze();
    }
    onChange?.(nextValue);
  }

  return (
    <div className="px-3 pb-3 pt-1 sm:px-4 sm:pb-4">
      {(statusText ||
        offline ||
        voiceError ||
        fileError ||
        sendError ||
        voiceState === 'recording' ||
        liveVoice?.active ||
        liveVoice?.error) && (
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
          {offline ? <span>Offline — sending disabled</span> : null}
          {!offline && statusText ? <span>{statusText}</span> : null}
          {voiceState === 'recording' ? (
            <Badge variant="destructive" pill>
              Recording {elapsed}s / {VOICE_MAX_SECONDS}s
            </Badge>
          ) : null}
          {liveVoice?.active ? (
            <Badge variant="secondary" pill>
              Live voice: {liveVoice.status}
              {liveVoice.status !== 'idle' ? (
                <button
                  type="button"
                  className="ml-1 underline"
                  onClick={liveVoice.toggleMute}
                >
                  {liveVoice.muted ? 'unmute' : 'mute'}
                </button>
              ) : null}
            </Badge>
          ) : null}
          {liveVoice?.error ? (
            <span className="text-[var(--error)]">{liveVoice.error}</span>
          ) : null}
          {voiceError ? (
            <span className="text-[var(--error)]">{voiceError}</span>
          ) : null}
          {fileError ? (
            <span className="text-[var(--error)]">{fileError}</span>
          ) : null}
          {sendError ? (
            <span className="text-[var(--error)]">{sendError}</span>
          ) : null}
        </div>
      )}
      {processingFiles.length > 0 ? (
        <div
          data-testid="attachment-progress"
          className="mb-2 space-y-2 rounded-xl border border-black/[0.08] bg-white/70 p-2.5 shadow-sm"
        >
          {processingFiles.map((file, index) => {
            const progress = uploadProgress[file.name];
            const phase = progress?.phase || 'queued';
            const uploadPhase = phase === 'upload' || phase === 'attach';
            const pct =
              uploadPhase && progress.total > 0
                ? Math.min(
                    100,
                    Math.round((progress.loaded / progress.total) * 100),
                  )
                : null;
            const mb = (bytes) =>
              `${(Number(bytes || 0) / (1024 * 1024)).toFixed(1)} MB`;
            const detail =
              phase === 'attach'
                ? '上传完成，正在交给 Hermes…'
                : phase === 'upload'
                  ? `上传中 ${pct ?? 0}% · ${mb(progress.loaded)} / ${mb(progress.total)}`
                  : '准备中…';
            return (
              <div key={`processing-${file.name}-${index}`}>
                <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                  <Loader2 size={13} className="shrink-0 animate-spin" />
                  <span className="truncate font-medium" title={file.name}>
                    {file.name}
                  </span>
                  <span className="ml-auto shrink-0 tabular-nums text-[var(--text-tertiary)]">
                    {detail}
                  </span>
                </div>
                <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-[var(--bg-tertiary)]">
                  <div
                    className={cn(
                      'h-full rounded-full bg-[var(--accent)] transition-[width] duration-200',
                      pct == null && 'animate-pulse',
                    )}
                    style={{
                      width:
                        pct == null
                          ? '35%'
                          : `${phase === 'attach' ? 100 : pct}%`,
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
      {files.length > 0 ? (
        <div
          data-testid="attachment-staged"
          className="mb-2 space-y-2 rounded-xl border border-black/[0.08] bg-white/70 p-2.5 shadow-sm"
        >
          {files.map((file, index) => {
            const progress = uploadProgress[file.name];
            const phase = progress?.phase || 'none';
            const uploadPhase =
              phase === 'upload' || phase === 'ready' || phase === 'attach';
            const pct =
              uploadPhase && progress.total > 0
                ? phase === 'ready'
                  ? 100
                  : Math.min(
                      100,
                      Math.round((progress.loaded / progress.total) * 100),
                    )
                : null;
            const mb = (bytes) =>
              `${(Number(bytes || 0) / (1024 * 1024)).toFixed(1)} MB`;
            const detail =
              phase === 'error'
                ? '上传失败，发送时会重试'
                : phase === 'ready'
                  ? '已就绪，点击发送'
                  : phase === 'attach'
                    ? '上传完成，正在交给 Hermes…'
                    : phase === 'upload'
                      ? `上传中 ${pct ?? 0}% · ${mb(progress.loaded)} / ${mb(progress.total)}`
                      : phase === 'queued'
                        ? '准备中…'
                        : '';
            return (
              <div key={`${file.name}-${index}`}>
                <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                  {uploadPhase ? (
                    <Loader2 size={13} className="shrink-0 animate-spin" />
                  ) : (
                    <Paperclip size={13} className="shrink-0" />
                  )}
                  <span className="truncate font-medium" title={file.name}>
                    {file.name}
                  </span>
                  {detail ? (
                    <span
                      className={cn(
                        'ml-auto shrink-0 tabular-nums',
                        phase === 'error'
                          ? 'text-[var(--error)]'
                          : 'text-[var(--text-tertiary)]',
                      )}
                    >
                      {detail}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="shrink-0 opacity-60 hover:opacity-100"
                    aria-label={`Remove ${file.name}`}
                    onClick={() => removeFile(index)}
                  >
                    ×
                  </button>
                </div>
                {uploadPhase ? (
                  <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-[var(--bg-tertiary)]">
                    <div
                      className={cn(
                        'h-full rounded-full bg-[var(--accent)] transition-[width] duration-200',
                        pct == null && 'animate-pulse',
                      )}
                      style={{
                        width:
                          pct == null
                            ? '35%'
                            : `${phase === 'attach' || phase === 'ready' ? 100 : pct}%`,
                      }}
                    />
                  </div>
                ) : null}
                {phase === 'error' && progress.error ? (
                  <div className="mt-1 text-[11px] text-[var(--error)]">
                    {progress.error}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      <div
        className={cn(
          'flex flex-col gap-2 rounded-2xl material-composer border border-black/[0.08] p-2.5',
          'transition-all duration-200',
          'focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent-muted)]',
          dragActive &&
            'border-[var(--accent)] ring-2 ring-[var(--accent-muted)]',
        )}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <input
          ref={fileRef}
          type="file"
          className="hidden"
          multiple
          onChange={(event) => {
            acceptFiles(Array.from(event.target.files || []));
            event.target.value = '';
          }}
        />
        <Textarea
          value={value}
          onChange={(event) => handleDraftChange(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={handlePaste}
          disabled={disabled || offline || voiceState === 'recording'}
          placeholder={
            offline
              ? 'Reconnect to send messages…'
              : voiceState === 'recording'
                ? 'Listening… transcript appears here'
                : isNarrow
                  ? 'Message Hermes…'
                  : 'Message Hermes… (Enter to send, Shift+Enter for newline, drop or paste files to attach)'
          }
          className={cn(
            'min-h-[40px] max-h-32 w-full resize-none border-transparent bg-transparent px-2 focus:border-transparent focus:ring-0',
          )}
          rows={1}
        />
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="shrink-0"
            disabled={disabled || offline || voiceState === 'recording'}
            onClick={() => fileRef.current?.click()}
            aria-label="Attach file"
            title="Attach file (any type; images and documents are read, other files go to the Hermes workspace)"
          >
            <Paperclip size={18} />
          </Button>
          {voiceState === 'recording' ? (
            <>
              <Button
                type="button"
                size="icon"
                variant="destructive"
                className="shrink-0"
                onClick={voice.stop}
                aria-label="Stop recording"
                title="Stop recording"
              >
                <Square size={16} />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="shrink-0"
                onClick={voice.cancel}
                aria-label="Cancel recording"
                title="Cancel recording"
              >
                <MicOff size={18} />
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="shrink-0"
              disabled={!micEnabled || liveVoice?.active}
              onClick={() => voice.start(value)}
              aria-label="Voice input"
              title="Voice input (Qwen realtime ASR)"
            >
              <Mic size={18} />
            </Button>
          )}
          {liveVoice ? (
            <Button
              type="button"
              size="icon"
              variant={liveVoice.active ? 'destructive' : 'ghost'}
              className={cn(
                'shrink-0',
                liveVoice.active &&
                  liveVoice.status === 'listening' &&
                  'animate-pulse',
              )}
              disabled={disabled || offline || voiceState === 'recording'}
              onClick={liveVoice.onToggle}
              aria-label={
                liveVoice.active ? 'End live voice' : 'Start live voice'
              }
              title={
                liveVoice.active
                  ? `End live voice (${liveVoice.status})`
                  : 'Live voice — full-duplex Qwen realtime, delegates to Hermes'
              }
            >
              <AudioLines size={18} />
            </Button>
          ) : null}
          <div
            className="mx-0.5 h-5 w-px shrink-0 bg-[var(--border)]"
            aria-hidden="true"
          />
          <ModelPicker
            models={models}
            currentModel={currentModel}
            currentTier={currentTier}
            pendingModel={pendingModel}
            loading={modelsLoading}
            switching={modelSwitching}
            disabled={disabled || offline || sessionSwitching}
            onSelect={onSwitchModel}
          />
          <div className="flex-1" />
          {running ? (
            <Button
              type="button"
              variant="destructive"
              className="shrink-0"
              onClick={() => onStop?.()}
            >
              <Square size={16} />
              Stop
            </Button>
          ) : (
            <Button
              type="button"
              className="shrink-0"
              disabled={!canSend}
              onClick={handleSend}
            >
              <SendHorizontal size={16} />
              Send
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
