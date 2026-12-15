'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import {
  setChatLayoutState,
} from '@/lib/hermes/chatLayoutBus';
import {
  DEFAULT_PANEL_STATE,
  loadPanelState,
  savePanelState,
} from '@/lib/hermes/panelState';
import {
  DEFAULT_CHAT_MODE,
  normalizeChatMode,
  resolveChatMode,
} from '@/lib/hermes/chatMode';
// 懒加载：DingTalk 客户端只在切到 DingTalk 标签时才下载，
// 避免它的整套依赖进 chat 首包（首屏默认是 Hermes）。
const DingTalkClient = dynamic(
  () => import('@/components/dingtalk/DingTalkClient'),
  { ssr: false, loading: () => null },
);
import ActivityDock from './ActivityDock';
import Composer from './Composer';
import PromptDialogs from './PromptDialogs';
import SessionSidebar from './SessionSidebar';
import Transcript from './Transcript';
import WorkspacePanel from './WorkspacePanel';

export default function ChatWorkspace({ chat, isOnline }) {
  const searchParams = useSearchParams();
  // The `?chatMode=` query is only an entry hint (deep link / shared URL):
  // persisted panel state stays the source of truth, so a stale or frozen URL
  // can never trap the workspace on the wrong tab.
  const urlChatMode = normalizeChatMode(searchParams.get('chatMode'));
  const initialDingTalkConversationId = searchParams.get('c');
  const initialSessionId = searchParams.get('session');

  const [panels, setPanels] = useState(DEFAULT_PANEL_STATE);
  const [hydrated, setHydrated] = useState(false);

  // 深链重试要用最新的 chat（state/resumeSession），保存到 ref。
  // effect 内赋值以满足 react-hooks 规则；声明在深链 effect 之前保证先执行。
  const chatRef = useRef(chat);
  useEffect(() => {
    chatRef.current = chat;
  });

  // 通知深链 /chat?session=<id>&chatMode=hermes：进页面后恢复指定会话。
  // resumeSession 自己负责 ensureConnected，不能等 connectionState 变 open
  // （冷启动时那一步可能要几十秒，等它就永远不触发）。
  // 此前只试一次、失败静默——冷启动慢于 200ms 窗口时用户落在默认会话且
  // 毫无提示。改为：等连接就绪 + 指数退避重试（封顶 ~60s），期间
  // session.selecting 的 loading 态本来就可见；最终失败给明确错误。
  useEffect(() => {
    if (!initialSessionId) return;
    let cancelled = false;
    let attempt = 0;
    const settleCheck = () => {
      const s = chatRef.current?.state;
      return (
        s?.storedSessionId === initialSessionId ||
        s?.liveSessionId === initialSessionId
      );
    };
    const run = async () => {
      while (!cancelled && !settleCheck() && attempt < 7) {
        attempt += 1;
        try {
          await Promise.resolve(chatRef.current?.resumeSession?.(initialSessionId));
        } catch {
          // 会话可能已被删除；由退避决定是否再试。
        }
        if (cancelled || settleCheck()) return;
        // 指数退避：1,2,4,8,15,15s —— 封顶 ~45s，之后停在默认会话并报错。
        await new Promise((resolve) =>
          window.setTimeout(resolve, Math.min(1000 * 2 ** (attempt - 1), 15000)),
        );
      }
      if (!cancelled && !settleCheck() && attempt >= 7) {
        chatRef.current?.dispatch?.({
          type: 'error',
          payload: { message: `未能打开会话 ${initialSessionId}（可能已删除），请从列表手动选择。` },
        });
      }
    };
    const timer = window.setTimeout(run, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };

  }, [initialSessionId]);
  const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
  const [mobileWorkspaceOpen, setMobileWorkspaceOpen] = useState(false);
  const frameRef = useRef(null);
  const [frameWidth, setFrameWidth] = useState(0);
  // Height of the diagnostics dock; floating panels must stop above it.
  const dockRef = useRef(null);
  const [dockHeight, setDockHeight] = useState(40);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) =>
      setFrameWidth(entry.contentRect.width),
    );
    observer.observe(frame);
    return () => observer.disconnect();
  }, [panels.chatMode, hydrated]);
  useLayoutEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;
    const observer = new ResizeObserver(([entry]) =>
      setDockHeight(entry.contentRect.height),
    );
    observer.observe(dock);
    return () => observer.disconnect();
  }, [hydrated]);
  // Floating composer + prompt cards: the transcript's bottom inset must follow
  // their real height. A clarify/approval card can double the overlay and used
  // to cover the latest assistant reply (hardcoded 144px).
  //
  // 用「悬浮层顶边 → 滚动区底边」的真实重叠量计算，而不是只看悬浮层自身
  // 高度：侧栏/诊断坞/手机软键盘改变布局时两者可能不再对齐，只看高度会留
  // 短，最后一条消息就被输入框压住。滚动区节点由 Transcript 回传。
  const composerOverlayRef = useRef(null);
  const [transcriptViewport, setTranscriptViewport] = useState(null);
  const [composerInset, setComposerInset] = useState(144);
  const measureComposerInset = useCallback(() => {
    const overlay = composerOverlayRef.current;
    if (!overlay) return;
    const overlayRect = overlay.getBoundingClientRect();
    const viewportRect = transcriptViewport?.getBoundingClientRect();
    // 悬浮层贴在聊天列底部，正常情况下底边与滚动区底边重合；取两者较小
    // 的下边界，保证既不多留白也不会留短。
    const bottom = viewportRect
      ? Math.min(overlayRect.bottom, viewportRect.bottom)
      : overlayRect.bottom;
    const next = Math.max(0, Math.ceil(bottom - overlayRect.top));
    setComposerInset((prev) => (prev === next ? prev : next));
  }, [transcriptViewport]);
  useLayoutEffect(() => {
    const overlay = composerOverlayRef.current;
    if (!overlay) return undefined;
    measureComposerInset();
    const observer = new ResizeObserver(measureComposerInset);
    observer.observe(overlay);
    if (transcriptViewport) observer.observe(transcriptViewport);
    window.addEventListener('resize', measureComposerInset);
    // 手机软键盘弹出时只有 visualViewport 变化（dvh 不一定跟着变）。
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener('resize', measureComposerInset);
    visualViewport?.addEventListener('scroll', measureComposerInset);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measureComposerInset);
      visualViewport?.removeEventListener('resize', measureComposerInset);
      visualViewport?.removeEventListener('scroll', measureComposerInset);
    };
  }, [hydrated, panels.chatMode, transcriptViewport, measureComposerInset]);

  useEffect(() => {
    const loaded = loadPanelState();
    loaded.chatMode = resolveChatMode(urlChatMode, loaded.chatMode);
    setPanels(loaded);
    setHydrated(true);
    // Hydrate once: later URL/event changes are applied by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply a `?chatMode=` change (deep link, or a link from another view).
  useEffect(() => {
    if (!hydrated || !urlChatMode) return;
    setPanels((current) =>
      current.chatMode === urlChatMode
        ? current
        : { ...current, chatMode: urlChatMode },
    );
  }, [hydrated, urlChatMode]);

  // The Header tabs dispatch this so switching modes never depends on the URL
  // changing: Next's router.replace() can be a no-op for a same-path query
  // change on a prerendered page, which used to leave the pane stuck.
  useEffect(() => {
    const handler = (event) => {
      const mode = normalizeChatMode(event.detail);
      if (!mode) return;
      setPanels((current) =>
        current.chatMode === mode ? current : { ...current, chatMode: mode },
      );
    };
    window.addEventListener('chat:set-mode', handler);
    return () => window.removeEventListener('chat:set-mode', handler);
  }, []);

  useEffect(() => {
    if (hydrated) savePanelState(panels);
  }, [panels, hydrated]);

  const centerMinWidth = 420;
  const dividerWidth = 4;
  const canDockSessions =
    hydrated &&
    frameWidth >= centerMinWidth + panels.sessionsWidth + dividerWidth;
  const showSessions = canDockSessions && panels.sessionsOpen;
  const canDockWorkspace =
    hydrated &&
    frameWidth >=
      centerMinWidth +
        panels.workspaceWidth +
        dividerWidth +
        (showSessions ? panels.sessionsWidth + dividerWidth : 0);
  const showWorkspace = canDockWorkspace && panels.workspaceOpen;

  // 向 Header 里的 ChatPanelToggles 发布当前面板状态（桌面 + 移动端均覆盖）
  useEffect(() => {
    if (!hydrated) return;
    setChatLayoutState({
      sessionsOpen: canDockSessions ? panels.sessionsOpen : mobileSessionsOpen,
      workspaceOpen: canDockWorkspace ? panels.workspaceOpen : mobileWorkspaceOpen,
      // Header tabs highlight the mode actually rendered here, not the URL.
      chatMode: panels.chatMode || DEFAULT_CHAT_MODE,
    });
  }, [
    hydrated,
    canDockSessions,
    canDockWorkspace,
    panels.sessionsOpen,
    panels.workspaceOpen,
    panels.chatMode,
    mobileSessionsOpen,
    mobileWorkspaceOpen,
  ]);

  // 监听 Header 发来的面板切换事件。桌面端切换 docked 面板，移动端切换 overlay。
  useEffect(() => {
    const handler = (e) => {
      const key = e.detail;
      if (key === 'sessionsOpen') {
        if (!canDockSessions) {
          setMobileSessionsOpen((prev) => !prev);
        } else {
          setPanels((current) => ({ ...current, sessionsOpen: !current.sessionsOpen }));
        }
      } else if (key === 'workspaceOpen') {
        if (!canDockWorkspace) {
          setMobileWorkspaceOpen((prev) => !prev);
        } else {
          setPanels((current) => ({ ...current, workspaceOpen: !current.workspaceOpen }));
        }
      }
    };
    window.addEventListener('chat:panel-toggle', handler);
    return () => window.removeEventListener('chat:panel-toggle', handler);
  }, [canDockSessions, canDockWorkspace]);

  // 当窗口 resize / 旋转到足以 dock 面板时，关闭对应的移动端 overlay，
  // 避免 overlay 盖住桌面端 docked 面板。
  // 依赖只挂 canDock*：setter 收到相同值时会 bail out，不会额外渲染。
  useEffect(() => {
    if (canDockSessions) setMobileSessionsOpen(false);
  }, [canDockSessions]);
  useEffect(() => {
    if (canDockWorkspace) setMobileWorkspaceOpen(false);
  }, [canDockWorkspace]);

  const chatMode = resolveChatMode(panels.chatMode);
  // memo'd SessionSidebar compares props shallowly; a fresh style object on
  // every render would defeat it.
  const sessionsStyle = useMemo(
    () => ({ width: panels.sessionsWidth }),
    [panels.sessionsWidth],
  );


  if (hydrated && chatMode === 'dingtalk') {
    return (
      <div
        ref={frameRef}
        data-layout="chat-frame"
        className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--background)]"
      >
        <DingTalkClient
          sidebarWidth={panels.sessionsWidth}
          initialActiveId={initialDingTalkConversationId}
        />
      </div>
    );
  }

  return (
    <div
      ref={frameRef}
      data-layout="chat-frame"
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-transparent"
    >
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showSessions ? (
          <>
            <SessionSidebar
              className="shrink-0 my-2 ml-2 rounded-2xl material-glass border border-black/[0.06] shadow-[var(--ambient-shadow)]"
              style={sessionsStyle}
              sessions={chat.sessions}
              loading={chat.sessionsLoading}
              error={chat.sessionsError}
              activeId={
                chat.state.pendingSessionId ||
                chat.state.storedSessionId ||
                chat.state.liveSessionId
              }
              query={chat.query}
              onQueryChange={chat.setQuery}
              onSearch={chat.refreshSessions}
              onNew={chat.createSession}
              onSelect={chat.resumeSession}
              onRename={chat.renameSession}
              onDelete={chat.removeSession}
              pinnedIds={chat.pinnedIds}
              searching={chat.searching}
            />
            <div
              className="w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-[var(--accent-muted)]"
              onMouseDown={(event) => {
                event.preventDefault();
                const startX = event.clientX;
                const startWidth = panels.sessionsWidth;
                function onMove(moveEvent) {
                  const next = startWidth + (moveEvent.clientX - startX);
                  setPanels((current) => ({
                    ...current,
                    sessionsWidth: Math.min(
                      420,
                      frameWidth -
                        centerMinWidth -
                        dividerWidth -
                        (showWorkspace
                          ? panels.workspaceWidth + dividerWidth
                          : 0),
                      Math.max(200, next),
                    ),
                  }));
                }
                function onUp() {
                  window.removeEventListener('mousemove', onMove);
                  window.removeEventListener('mouseup', onUp);
                }
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onUp);
              }}
            />
          </>
        ) : null}

        <div
          className="relative flex min-h-0 min-w-0 flex-1 flex-col"
          style={{
            minWidth:
              showSessions || showWorkspace ? centerMinWidth : undefined,
          }}
        >
          {chat.bootstrapError ? (
            <div className="border-b border-[var(--error)]/30 bg-[color:color-mix(in_srgb,var(--error-container)_18%,transparent)] px-4 py-3 text-sm text-[var(--on-error-container)]">
              {chat.bootstrapError}
            </div>
          ) : null}
          <Transcript
            messages={chat.state.messages}
            tools={chat.state.tools}
            title={chat.state.title}
            model={chat.state.model}
            connectionState={chat.state.connectionState}
            error={chat.state.error}
            switchSeq={chat.sessionSwitchSeq}
            sessionKey={
              chat.state.liveSessionId || chat.state.storedSessionId || ''
            }
            bottomInset={composerInset}
            onViewportRef={setTranscriptViewport}
            onEditMessage={chat.editMessage}
            onRewindMessage={chat.rewindMessage}
            onRegenerateMessage={chat.regenerateMessage}
            rewindingId={chat.rewindingId}
            // While a session switch is still binding, `liveSessionId` points
            // at the session we are leaving while the cached transcript on
            // screen already belongs to the target. Enabling rewind then would
            // send `session.undo` to the wrong conversation (and truncate the
            // visible one locally only). Wait for `session.bound`.
            canRewind={
              !chat.state.running &&
              Boolean(chat.state.liveSessionId) &&
              !chat.state.pendingSessionId &&
              !chat.state.switching
            }
          />
          {/* 输入框悬浮层：Transcript 占满整列，消息从输入框背后滚过，
              由 .material-composer 呈现磨砂玻璃。PromptDialogs 跟随输入框
              一起悬浮，避免被对方遮挡。 */}
          <div
            ref={composerOverlayRef}
            data-composer-inset={composerInset}
            className="absolute inset-x-0 bottom-0 z-10"
          >
            <div
              className="chat-frost-fade pointer-events-none absolute inset-x-0 bottom-0 h-40"
              aria-hidden="true"
            />
            <PromptDialogs
              approval={chat.state.approval}
              clarify={chat.state.clarify}
              sudo={chat.state.sudo}
              secret={chat.state.secret}
              onApproval={chat.respondApproval}
              onClarify={chat.respondClarify}
              onSecret={chat.respondSecret}
            />
            <Composer
              value={chat.draft}
              onChange={chat.updateDraft}
              onSend={chat.sendMessage}
              onStageFile={chat.stageAttachment}
              onStop={chat.stop}
              running={chat.state.running}
              disabled={Boolean(chat.bootstrapError)}
              offline={!isOnline}
              statusText={chat.state.statusText}
              models={chat.models}
              currentModel={chat.currentModel}
              currentTier={chat.currentTier}
              pendingModel={chat.pendingModel}
              modelsLoading={chat.modelsLoading}
              modelSwitching={chat.modelSwitching}
              sessionSwitching={
                Boolean(chat.state.pendingSessionId) || chat.state.switching
              }
              onSwitchModel={chat.switchModel}
            />
          </div>
        </div>

        {showWorkspace ? (
          <>
            <div
              className="w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-[var(--accent-muted)]"
              onMouseDown={(event) => {
                event.preventDefault();
                const startX = event.clientX;
                const startWidth = panels.workspaceWidth;
                function onMove(moveEvent) {
                  const next = startWidth - (moveEvent.clientX - startX);
                  setPanels((current) => ({
                    ...current,
                    workspaceWidth: Math.min(
                      520,
                      frameWidth -
                        centerMinWidth -
                        dividerWidth -
                        (showSessions
                          ? panels.sessionsWidth + dividerWidth
                          : 0),
                      Math.max(220, next),
                    ),
                  }));
                }
                function onUp() {
                  window.removeEventListener('mousemove', onMove);
                  window.removeEventListener('mouseup', onUp);
                }
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onUp);
              }}
            />
            <WorkspacePanel
              className="shrink-0"
              style={{ width: panels.workspaceWidth }}
              tab={panels.workspaceTab}
              onTabChange={(workspaceTab) =>
                setPanels((current) => ({ ...current, workspaceTab }))
              }
              artifacts={chat.state.artifacts}
              todos={chat.state.todos}
              runtime={chat.runtime}
              usage={chat.state.usage}
              usageBaseline={chat.state.usageBaseline}
              coldStats={chat.state.coldStats}
              running={chat.state.running}
              statsOpen={panels.statsOpen}
              onStatsToggle={() =>
                setPanels((current) => ({
                  ...current,
                  statsOpen: !current.statsOpen,
                }))
              }
            />
          </>
        ) : null}
      </div>

      <div ref={dockRef}>
        <ActivityDock
          open={panels.activityOpen}
          height={panels.activityHeight}
          onToggle={() =>
            setPanels((current) => ({
              ...current,
              activityOpen: !current.activityOpen,
            }))
          }
          activity={chat.state.activity}
          statusText={chat.state.statusText}
        />
      </div>

      {mobileSessionsOpen ? (
        <div
          className="fixed inset-0 z-[60] portrait:top-[calc(var(--header-height)+var(--chrome-top,0px))]"
          style={{ bottom: dockHeight }}
        >
          <button
            type="button"
            className="absolute inset-0 bg-black/40"
            aria-label="Close sessions"
            onClick={() => setMobileSessionsOpen(false)}
          />
          <div className="absolute inset-y-0 left-0 w-[min(320px,90vw)] bg-[var(--surface-card)] shadow-xl">
            <SessionSidebar
              className="h-full"
              sessions={chat.sessions}
              loading={chat.sessionsLoading}
              error={chat.sessionsError}
              activeId={
                chat.state.pendingSessionId ||
                chat.state.storedSessionId ||
                chat.state.liveSessionId
              }
              query={chat.query}
              onQueryChange={chat.setQuery}
              onSearch={chat.refreshSessions}
              onNew={async () => {
                await chat.createSession();
                setMobileSessionsOpen(false);
              }}
              onSelect={async (id) => {
                await chat.resumeSession(id);
                setMobileSessionsOpen(false);
              }}
              onRename={chat.renameSession}
              onDelete={chat.removeSession}
              pinnedIds={chat.pinnedIds}
              searching={chat.searching}
            />
          </div>
        </div>
      ) : null}

      {mobileWorkspaceOpen ? (
        <div
          className="fixed inset-0 z-[60] portrait:top-[calc(var(--header-height)+var(--chrome-top,0px))]"
          style={{ bottom: dockHeight }}
        >
          <button
            type="button"
            className="absolute inset-0 bg-black/40"
            aria-label="Close workspace"
            onClick={() => setMobileWorkspaceOpen(false)}
          />
          <div className="absolute inset-y-0 right-0 w-[min(360px,92vw)] bg-[var(--surface-card)] shadow-xl">
            <WorkspacePanel
              className="h-full"
              tab={panels.workspaceTab}
              onTabChange={(workspaceTab) =>
                setPanels((current) => ({ ...current, workspaceTab }))
              }
              artifacts={chat.state.artifacts}
              todos={chat.state.todos}
              runtime={chat.runtime}
              usage={chat.state.usage}
              usageBaseline={chat.state.usageBaseline}
              coldStats={chat.state.coldStats}
              running={chat.state.running}
              statsOpen={panels.statsOpen}
              onStatsToggle={() =>
                setPanels((current) => ({
                  ...current,
                  statsOpen: !current.statsOpen,
                }))
              }
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
