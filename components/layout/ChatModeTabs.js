'use client';

import { useEffect, useState } from 'react';
import { TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  getChatLayoutState,
  onChatLayoutChange,
} from '@/lib/hermes/chatLayoutBus';
import { DEFAULT_CHAT_MODE, normalizeChatMode } from '@/lib/hermes/chatMode';

/**
 * Chat mode switcher shown in the top app header.
 *
 * The rendered mode comes from the workspace via chatLayoutBus (the workspace
 * is the single source of truth, backed by localStorage), so the highlight can
 * never disagree with the visible pane. A click both dispatches an immediate
 * in-app switch and mirrors the choice into `?chatMode=` for shareable URLs —
 * the click never depends on the URL navigation succeeding, because Next's
 * router.replace() treats a same-path query change on this prerendered page as
 * a no-op (which made the switch feel stuck on DingTalk).
 *
 * Deliberately does not read `useSearchParams()` while rendering: the page is
 * prerendered without a query, so reading it during hydration produced a text
 * mismatch (React #418). The workspace applies the URL hint after hydration and
 * then publishes the settled mode here.
 */
export default function ChatModeTabs() {
  const [layout, setLayout] = useState(null);

  useEffect(() => {
    setLayout(getChatLayoutState());
    return onChatLayoutChange(setLayout);
  }, []);

  const chatMode =
    normalizeChatMode(layout?.chatMode) || DEFAULT_CHAT_MODE;

  function selectMode(mode) {
    window.dispatchEvent(new CustomEvent('chat:set-mode', { detail: mode }));
    // Mirror to the address bar directly: router.replace() is a no-op for a
    // search-param-only change on this page, but the reload/share URL must
    // still carry the choice, otherwise a reload would restore the old mode.
    const params = new URLSearchParams(window.location.search);
    params.set('chatMode', mode);
    const url = `/chat?${params.toString()}`;
    if (`${window.location.pathname}${window.location.search}` === url) return;
    try {
      window.history.replaceState(window.history.state, '', url);
    } catch {
      // Non-critical: the in-app switch already happened.
    }
  }

  return (
    <TabsList className="ml-3">
      <TabsTrigger
        active={chatMode === 'hermes'}
        onClick={() => selectMode('hermes')}
      >
        Hermes
      </TabsTrigger>
      <TabsTrigger
        active={chatMode === 'dingtalk'}
        onClick={() => selectMode('dingtalk')}
      >
        DingTalk
      </TabsTrigger>
    </TabsList>
  );
}
