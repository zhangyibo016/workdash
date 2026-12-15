'use client';

import { useEffect, useState } from 'react';
import {
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  getChatLayoutState,
  onChatLayoutChange,
} from '@/lib/hermes/chatLayoutBus';

/**
 * Sessions / Workspace 面板开关按钮。显示在 Header 的 Chat 模式切换右侧。
 * 通过 chatLayoutBus 与 ChatWorkspace 同步状态，不需要 context 或 props。
 *
 * 点击时通过 CustomEvent 通知 ChatWorkspace 切换；持久化统一由
 * ChatWorkspace 的 savePanelState 处理。
 */
export default function ChatPanelToggles() {
  const [state, setState] = useState(() => getChatLayoutState());

  useEffect(() => onChatLayoutChange(setState), []);

  function toggle(key) {
    // 只通知 ChatWorkspace 切换；持久化由 ChatWorkspace 的 savePanelState 统一负责。
    window.dispatchEvent(
      new CustomEvent('chat:panel-toggle', { detail: key }),
    );
  }

  const sessionsOpen = state?.sessionsOpen ?? false;
  const workspaceOpen = state?.workspaceOpen ?? false;

  return (
    <>
      <Button
        size="icon"
        variant="ghost"
        className="ml-1 h-8 w-8 shrink-0"
        aria-label={sessionsOpen ? 'Close sessions' : 'Open sessions'}
        title={sessionsOpen ? 'Close sessions' : 'Sessions'}
        onClick={() => toggle('sessionsOpen')}
      >
        {sessionsOpen ? (
          <PanelLeftClose size={16} />
        ) : (
          <PanelLeftOpen size={16} />
        )}
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className="h-8 w-8 shrink-0"
        aria-label={workspaceOpen ? 'Close workspace' : 'Open workspace'}
        title={workspaceOpen ? 'Close workspace' : 'Workspace'}
        onClick={() => toggle('workspaceOpen')}
      >
        {workspaceOpen ? (
          <PanelRightClose size={16} />
        ) : (
          <PanelRightOpen size={16} />
        )}
      </Button>
    </>
  );
}