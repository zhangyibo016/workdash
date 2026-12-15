'use client';

import { usePathname } from 'next/navigation';
import { useSidebarCollapsed } from './MobileNavContext';
import ActivityReporter from './ActivityReporter';

export default function AppShell({ children }) {
  const { collapsed } = useSidebarCollapsed();
  const pathname = usePathname();
  const isChat = pathname === '/chat' || pathname?.startsWith('/chat/');
  const isMail = pathname === '/mail' || pathname?.startsWith('/mail/');
  const isHermesFrame = pathname === '/hermes-frame';
  const isOpencodeFrame = pathname === '/opencode-frame';
  const isWechatFrame = pathname === '/wechat-frame';
  const isSandboxDesktop = pathname === '/sandbox-desktop';
  const isMagpie = pathname === '/magpie';
  const isEnglish =
    pathname === '/english' || pathname?.startsWith('/english/');
  const isTerminal = pathname === '/terminal';
  const isBrowser = pathname === '/browser';

  return (
    <div
      className="app-shell"
      data-layout="app-shell"
      data-sidebar-collapsed={collapsed ? 'true' : 'false'}
      data-route={
        isChat
          ? 'chat'
          : isMail
            ? 'mail'
            : isHermesFrame
              ? 'hermes-frame'
              : isOpencodeFrame
                ? 'opencode-frame'
                : isWechatFrame
                  ? 'wechat-frame'
                  : isSandboxDesktop
                    ? 'sandbox-desktop'
                    : isMagpie
                      ? 'magpie'
                      : isEnglish
                        ? 'english'
                        : isTerminal
                          ? 'terminal'
                          : isBrowser
                            ? 'browser'
                            : 'default'
      }
    >
      <ActivityReporter />
      {children}
    </div>
  );
}
