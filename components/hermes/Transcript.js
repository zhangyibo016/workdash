'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { createReplyPlaybackController } from '@/lib/hermes/voicePlayback';
import { groupTranscriptRows } from '@/lib/hermes/transcriptGrouper';
import MessageBubble from './MessageBubble';
import WorkTrace from './WorkTrace';

const BOTTOM_THRESHOLD_PX = 80;
/** 首屏只渲染末尾 N 行；更早的按需展开。几百条消息的会话一次全量
    渲染会把主线程冻住几百毫秒，这是打开旧会话卡顿的最大来源。 */
const INITIAL_VISIBLE_ROWS = 80;
const EXPAND_STEP = 120;

function Transcript({
  messages,
  tools,
  title,
  model,
  connectionState,
  error,
  sessionKey = '',
  switchSeq = 0,
  bottomInset = 0,
  switching = false,
  onViewportRef,
  onEditMessage,
  onRewindMessage,
  onRegenerateMessage,
  rewindingId = null,
  canRewind = false,
}) {
  const endRef = useRef(null);
  const scrollRef = useRef(null);
  // 悬浮输入框会盖住滚动区底部，最近的一条消息要留出这段高度。
  // handleScroll / scrollToBottom 是稳定引用（保 memo），所以把最新值放在
  // ref 里而不是挂依赖。
  const bottomInsetRef = useRef(bottomInset);
  bottomInsetRef.current = bottomInset;
  const followRef = useRef(true);
  const lastUserRowIdRef = useRef(null);
  const controllerRef = useRef(null);
  const [playback, setPlayback] = useState({ state: 'idle', activeId: null });
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_ROWS);
  // 展开「更早消息」时的滚动锚点：展开会在顶部插入内容，不锚定的话
  // 视口里的消息会整个跳走。
  const expandAnchorRef = useRef(null);
  const rows = useMemo(
    () => groupTranscriptRows(messages, tools),
    [messages, tools],
  );
  const hiddenRowCount = Math.max(0, rows.length - visibleCount);
  const visibleRows = useMemo(
    () => (hiddenRowCount > 0 ? rows.slice(-visibleCount) : rows),
    [rows, visibleCount, hiddenRowCount],
  );
  // 只有最新一轮的助手回复可以「重新生成」：更早的回复后面已经有新提问，
  // 回滚会连带删掉用户后来发的内容。
  const lastAssistantRowId = useMemo(() => {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i].type === 'assistant') return rows[i].id;
    }
    return null;
  }, [rows]);

  useEffect(() => {
    const controller = createReplyPlaybackController();
    controllerRef.current = controller;
    const unsubscribe = controller.subscribe(setPlayback);
    return () => {
      unsubscribe();
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  // Stop playback when the active session changes. NOTE: follow 滚动不在这里
  // 重置——sessionKey 要等 WS session.bound 才变（握手后 1-3 秒），用户此时
  // 往往已经在翻快照渲染出的历史，这里强制 follow=true 会把人拽回底部。
  // 跟随重置交给 switchSeq（用户点击切换的那一刻）。
  useEffect(() => {
    controllerRef.current?.stop();
    setHasNewBelow(false);
  }, [sessionKey]);

  // 用户发起的会话切换：立即恢复跟随，新会话 rows 一到就跳到底部；
  // 窗口也重置回首屏大小 —— 每个会话都从「末尾 80 行」看起。
  useEffect(() => {
    followRef.current = true;
    lastUserRowIdRef.current = null;
    setVisibleCount(INITIAL_VISIBLE_ROWS);
    expandAnchorRef.current = null;
  }, [switchSeq]);

  /** 展开更早的消息：记录展开前的滚动几何，渲染后按高度差补偿 scrollTop。 */
  const handleShowEarlier = useCallback(() => {
    const el = scrollRef.current;
    expandAnchorRef.current = el
      ? { height: el.scrollHeight, top: el.scrollTop }
      : null;
    setVisibleCount((count) => count + EXPAND_STEP);
  }, []);

  useEffect(() => {
    const anchor = expandAnchorRef.current;
    if (!anchor) return;
    expandAnchorRef.current = null;
    const el = scrollRef.current;
    if (el) el.scrollTop = anchor.top + (el.scrollHeight - anchor.height);
  }, [rows, visibleCount]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    // 底部内边距不算内容：用户看到最后一条消息贴在输入框上沿时，
    // distanceFromBottom 约等于 bottomInset，此时也算「已到底」。
    const following =
      distanceFromBottom <= BOTTOM_THRESHOLD_PX + (bottomInsetRef.current || 0);
    followRef.current = following;
    if (following) setHasNewBelow(false);
  }, []);

  // 稳定引用：MessageBubble 用 memo 精确比较，这个回调每次渲染重建
  // 会把 memo 全部打穿。
  const handleTogglePlayback = useCallback((messageId, text) => {
    controllerRef.current?.toggle(messageId, text);
  }, []);

  const scrollToBottom = useCallback((behavior = 'smooth') => {
    // 只滚对话容器自身，不用 scrollIntoView —— 那会连带滚动祖先容器，
    // 且流式期间每个 token 重启一次 smooth 动画，视觉上就是「一直跳」。
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior });
    } else {
      endRef.current?.scrollIntoView({ behavior, block: 'end' });
    }
    followRef.current = true;
    setHasNewBelow(false);
  }, []);

  useEffect(() => {
    const lastUserRow = [...rows].reverse().find((row) => row.type === 'user');
    const isNewUserRow =
      lastUserRow && lastUserRow.id !== lastUserRowIdRef.current;
    if (lastUserRow) lastUserRowIdRef.current = lastUserRow.id;

    const streaming = rows.some(
      (row) =>
        (row.type === 'assistant' && row.message?.streaming) ||
        (row.type === 'work' && row.running),
    );

    if (isNewUserRow || followRef.current) {
      scrollToBottom(streaming ? 'auto' : 'smooth');
    } else {
      setHasNewBelow(true);
    }
  }, [rows, connectionState, scrollToBottom]);

  // 悬浮输入框/提问卡片变高时，底部内边距随之增大：跟随时重新贴底，
  // 否则最新一条回复会被卡片盖住。仅跟随时滚，不打断用户回看历史。
  useEffect(() => {
    if (followRef.current) scrollToBottom('auto');
  }, [bottomInset, scrollToBottom]);

  // 滚动节点同时暴露给 ChatWorkspace（测量输入框与滚动区的真实重叠），
  // 顺手保持内部的 scrollRef。
  const setScrollNode = useCallback(
    (node) => {
      scrollRef.current = node;
      onViewportRef?.(node);
    },
    [onViewportRef],
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-4 py-3">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-[var(--text-primary)]">
            {title || 'New chat'}
            <span className="font-normal text-[var(--text-muted)]">
              {' '}
              · {model || 'default'} · {connectionState}
            </span>
          </h2>
        </div>
      </div>

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <ScrollArea
          ref={setScrollNode}
          onScroll={handleScroll}
          style={bottomInset ? { scrollPaddingBottom: bottomInset } : undefined}
          className="flex-1 px-3 py-4 sm:px-6"
        >
          <div
            className="mx-auto flex max-w-[var(--chat-stream-max-width)] flex-col gap-[var(--chat-message-gap)]"
            style={bottomInset ? { paddingBottom: bottomInset } : undefined}
          >
            {rows.length === 0 ? (
              switching ? (
                <div className="px-6 py-16 text-center">
                  <p className="text-sm text-[var(--text-muted)]">
                    正在加载会话…
                  </p>
                </div>
              ) : (
                <div className="px-6 py-16 text-center">
                  <h3 className="text-lg font-semibold text-[var(--text-primary)]">
                    Ask Hermes anything
                  </h3>
                  <p className="mt-2 text-sm text-[var(--text-secondary)]">
                    Your tasks, calendar, meetings, and notes in one thread.
                    Tool calls and reasoning show as a compact summary above
                    each answer.
                  </p>
                </div>
              )
            ) : null}

            {hiddenRowCount > 0 ? (
              <button
                type="button"
                onClick={handleShowEarlier}
                className="mx-auto w-fit rounded-full border border-[var(--border)] bg-[var(--surface-container-low)] px-3 py-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
              >
                显示更早的 {hiddenRowCount} 条消息
              </button>
            ) : null}

            {visibleRows.map((row) => {
              if (row.type === 'work') {
                return (
                  <div key={row.id} className="flex justify-start">
                    <WorkTrace
                      summary={row.summary}
                      reasoning={row.reasoning}
                      tools={row.tools}
                      running={row.running}
                      interrupted={row.interrupted}
                    />
                  </div>
                );
              }
              if (
                row.type === 'user' ||
                row.type === 'assistant' ||
                row.type === 'other'
              ) {
                return (
                  <MessageBubble
                    key={row.id}
                    message={row.message}
                    playbackActiveId={playback.activeId}
                    playbackState={playback.state}
                    onTogglePlayback={handleTogglePlayback}
                    onEditMessage={onEditMessage}
                    onRewindMessage={onRewindMessage}
                    onRegenerateMessage={onRegenerateMessage}
                    canRewind={canRewind}
                    canRegenerate={canRewind && row.id === lastAssistantRowId}
                    rewindingId={rewindingId}
                  />
                );
              }
              return null;
            })}

            {error ? (
              <div className="rounded-xl border border-[var(--error)]/30 bg-[color:color-mix(in_srgb,var(--error-container)_18%,transparent)] px-3 py-2 text-sm text-[var(--on-error-container)]">
                {error}
              </div>
            ) : null}
            <div ref={endRef} />
          </div>
        </ScrollArea>

        {hasNewBelow ? (
          <button
            type="button"
            onClick={() => scrollToBottom('smooth')}
            className="absolute left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-card)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] shadow-md backdrop-blur-md transition-colors hover:bg-[var(--surface-container-low)]"
            style={{ bottom: bottomInset + 12 }}
          >
            <ArrowDown size={13} />
            New messages
          </button>
        ) : null}
      </div>
    </div>
  );
}

export default memo(Transcript);
