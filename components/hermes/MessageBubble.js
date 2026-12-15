'use client';

import { memo, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  File,
  FileSpreadsheet,
  FileText,
  Image,
  Loader2,
  Pencil,
  Presentation,
  RotateCcw,
  SendHorizontal,
  Undo2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import Markdown from '@/components/ui/Markdown';
import {
  canSpeakReply,
  playbackButtonLabel,
  playbackButtonState,
} from '@/lib/hermes/voicePlayback';
import { cn } from '@/lib/utils';

function attachmentIcon(file) {
  const name = String(file?.name || '').toLowerCase();
  const type = String(file?.type || '');
  if (type.startsWith('image/')) return Image;
  if (/\.(xls|xlsx|ods|csv)$/.test(name)) return FileSpreadsheet;
  if (/\.(ppt|pptx|odp)$/.test(name)) return Presentation;
  if (
    type === 'application/pdf' ||
    /\.(pdf|doc|docx|odt|rtf|txt|md|html?)$/.test(name)
  ) {
    return FileText;
  }
  return File;
}

/* 恒速打字机：把「一块一块蹦」的流式 token 平滑成匀速显示。
   每 80ms 释放一批字符（速度 = 缺口的 12%，缺口越大追得越快但始终平滑）；
   挂载/换消息时直接「续播」——只对之后新到达的字符做动画，
   避免切回会话时追赶大积压导致整页冻结。 */
function useSmoothText(targetText, enabled, resetKey) {
  const [shownLen, setShownLen] = useState((targetText || '').length);
  const shownRef = useRef((targetText || '').length);

  const lastKeyRef = useRef(resetKey);
  if (lastKeyRef.current !== resetKey) {
    lastKeyRef.current = resetKey;
    shownRef.current = (targetText || '').length;
  }

  useEffect(() => {
    if (!enabled) {
      shownRef.current = (targetText || '').length;
      setShownLen(shownRef.current);
      return;
    }
    const interval = (targetText || '').length > 6000 ? 120 : 80;
    const id = setInterval(() => {
      const deficit = (targetText || '').length - shownRef.current;
      if (deficit <= 0) return;
      const step = Math.max(4, Math.ceil(deficit * 0.12));
      shownRef.current = Math.min(targetText.length, shownRef.current + step);
      setShownLen(shownRef.current);
    }, interval);
    return () => clearInterval(id);
  }, [targetText, enabled]);

  return (targetText || '').slice(0, shownLen);
}

/**
 * User / assistant answer bubble.
 * Tool/reasoning activity is rendered separately via WorkTrace.
 */

function MessageBubbleInner({
  message,
  playbackActiveId = null,
  playbackState = 'idle',
  onTogglePlayback,
  onEditMessage,
  onRewindMessage,
  onRegenerateMessage,
  canRewind = false,
  canRegenerate = false,
  rewindingId = null,
}) {
  const isUser = message.role === 'user';
  const isAssistant = message.role === 'assistant';
  const [localError, setLocalError] = useState('');
  const [copyState, setCopyState] = useState('idle');
  const copyTimerRef = useRef(null);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState('');
  const rewinding = rewindingId === (message.turn_id || message.id);
  const anyRewinding = rewindingId != null;
  const speakable = canSpeakReply(message);
  // 流式中的助手回复走恒速打字机 + 逐词显现；历史消息/用户消息整段渲染
  const streamingText = useSmoothText(
    message.content || '',
    isAssistant && Boolean(message.streaming),
    message.id,
  );
  const displayContent =
    isAssistant && message.streaming ? streamingText : message.content;

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  async function handleCopyClick() {
    try {
      await navigator.clipboard.writeText(message.content || '');
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopyState('idle'), 1500);
  }
  const buttonState = playbackButtonState(
    playbackState,
    playbackActiveId,
    message.id,
  );
  const label = playbackButtonLabel(buttonState);

  async function handleSpeakClick() {
    if (!speakable || !onTogglePlayback) return;
    setLocalError('');
    try {
      await onTogglePlayback(message.id, message.content || '');
    } catch (error) {
      setLocalError(error?.message || 'Speech failed');
    }
  }

  function startEditing() {
    setEditText(message.content || '');
    setEditing(true);
  }

  async function submitEdit() {
    const text = editText.trim();
    if (!text || rewinding || !onEditMessage) return;
    const result = await onEditMessage(message, text);
    if (result) setEditing(false);
  }

  async function handleRewind() {
    if (rewinding || !onRewindMessage) return;
    await onRewindMessage(message);
  }

  async function handleRegenerate() {
    if (anyRewinding || !onRegenerateMessage) return;
    await onRegenerateMessage(message);
  }

  if (message.role === 'tool') {
    // History tool rows are folded into WorkTrace; keep a silent fallback.
    return null;
  }

  return (
    <div
      className={cn(
        'group flex w-full flex-col',
        isUser ? 'items-end' : 'items-start',
      )}
    >
      <div
        className={cn(
          'max-w-[min(1000px,92%)] min-w-0 text-base',
          isUser
            ? 'rounded-2xl bg-[var(--chat-user-bubble-bg)] px-4 py-3 text-[var(--chat-user-bubble-fg)] shadow-sm backdrop-blur-xl'
            : 'text-[var(--chat-ai-bubble-fg)]',
        )}
      >
        {/* 角色标签（You / Hermes）已移除：气泡位置本身就区分了双方。
            流式/中断徽标和朗读按钮保留。 */}
        {message.streaming || message.interrupted || speakable ? (
          <div className="mb-1 flex items-center gap-2">
            {message.streaming && (
              <Badge
                variant="secondary"
                className="bg-white/20 text-[10px] text-inherit"
              >
                streaming
              </Badge>
            )}
            {message.interrupted && (
              <Badge variant="destructive" className="text-[10px]">
                interrupted
              </Badge>
            )}
            {speakable ? (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="ml-auto h-7 w-7 shrink-0"
                onClick={handleSpeakClick}
                aria-label={label}
                title={label}
              >
                {buttonState === 'synthesizing' ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : buttonState === 'playing' ? (
                  <VolumeX size={14} />
                ) : (
                  <Volume2 size={14} />
                )}
              </Button>
            ) : null}
          </div>
        ) : null}

        {isUser ? (
          editing ? (
            <div className="w-[min(640px,78vw)]">
              <textarea
                value={editText}
                onChange={(event) => setEditText(event.target.value)}
                rows={Math.min(8, Math.max(2, editText.split('\n').length))}
                autoFocus
                className="w-full resize-y rounded-xl border border-black/10 bg-[var(--surface-card)] px-3 py-2 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent-muted)]"
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    (event.metaKey || event.ctrlKey)
                  ) {
                    event.preventDefault();
                    submitEdit();
                  } else if (event.key === 'Escape') {
                    setEditing(false);
                  }
                }}
              />
              <div className="mt-2 flex items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={rewinding}
                  onClick={() => setEditing(false)}
                >
                  <X size={14} />
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={rewinding || !editText.trim()}
                  onClick={submitEdit}
                  title="Rewind to this message and resend the edited text"
                >
                  {rewinding ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <SendHorizontal size={14} />
                  )}
                  Save &amp; resend
                </Button>
              </div>
            </div>
          ) : (
            <div className="whitespace-pre-wrap break-words">
              {message.content}
            </div>
          )
        ) : (
          <Markdown
            className={cn(
              'break-words text-base',
              message.streaming && 'msg-streaming',
            )}
            streamReveal={Boolean(message.streaming)}
          >
            {displayContent || (message.streaming ? '…' : '')}
          </Markdown>
        )}

        {(buttonState === 'error' || localError) && speakable ? (
          <p className="mt-2 text-xs text-[var(--on-error-container)]">
            {localError || 'Could not play speech. Tap the speaker to retry.'}
          </p>
        ) : null}

        {Array.isArray(message.attachments) &&
        message.attachments.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {message.attachments.map((file) => {
              const Icon = attachmentIcon(file);
              return (
                <Badge key={`${file.name}-${file.size}`} variant="secondary">
                  <Icon size={12} className="mr-1" />
                  {file.name || 'attachment'}
                </Badge>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* 用户消息：编辑并重发 / 回滚到此处（删除这条及之后的消息）。
          桌面端悬停显示，触屏（窄屏）常显。 */}
      {isUser && !editing && canRewind && (onEditMessage || onRewindMessage) ? (
        <div className="mt-1 flex items-center gap-1 text-[var(--text-muted)] transition-opacity md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100">
          {onEditMessage ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              disabled={rewinding}
              onClick={startEditing}
              aria-label="Edit message"
              title="编辑并重发（从这里截断，之后的消息会被移除）"
            >
              <Pencil size={14} />
            </Button>
          ) : null}
          {onRewindMessage ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              disabled={rewinding}
              onClick={handleRewind}
              aria-label="Roll back to here"
              title="回滚到此处：删除这条消息及其之后的所有内容，文本放回输入框"
            >
              {rewinding ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Undo2 size={14} />
              )}
            </Button>
          ) : null}
        </div>
      ) : null}

      {isAssistant && !message.streaming ? (
        <div className="mt-1 flex items-center gap-1">
          {message.content ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 text-[var(--text-muted)]"
              onClick={handleCopyClick}
              aria-label="Copy message"
              title={
                copyState === 'copied'
                  ? 'Copied'
                  : copyState === 'error'
                    ? 'Copy failed'
                    : 'Copy message'
              }
            >
              {copyState === 'copied' ? (
                <Check size={14} />
              ) : (
                <Copy size={14} />
              )}
            </Button>
          ) : null}
          {canRegenerate && onRegenerateMessage && message.content ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 text-[var(--text-muted)]"
              disabled={anyRewinding}
              onClick={handleRegenerate}
              aria-label="Regenerate reply"
              title="重新生成：回滚到这条回复对应的提问并重新发送"
            >
              {anyRewinding ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <RotateCcw size={14} />
              )}
            </Button>
          ) : null}
          {copyState === 'error' ? (
            <span className="text-xs text-[var(--on-error-container)]">
              Copy failed — clipboard unavailable
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// memo：流式输出每来一条 delta 只应重渲染正在流式的那条气泡，
// 历史气泡的 message 引用不变，直接跳过（Markdown 重 parse 很贵）。
export default memo(MessageBubbleInner);
