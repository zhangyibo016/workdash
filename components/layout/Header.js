'use client';

import { Suspense } from 'react';
import { usePathname } from 'next/navigation';
import { Menu, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useMobileNav } from './MobileNavContext';
import HeaderWord from './HeaderWord';
import ThemeSwitcher from './ThemeSwitcher';
import CommandPalette from './CommandPalette';
import ChatModeTabs from './ChatModeTabs';
import ChatPanelToggles from './ChatPanelToggles';
import NetworkStatusDot from './NetworkStatusDot';
import MessageBell from './MessageBell';
import { cn } from '@/lib/utils';

const PAGE_TITLES = {
  '/chat': 'Chat',
  '/projects': 'Projects',
  '/gitlab': 'GitLab',
  '/dingtalk-monitor': '消息监控',
  '/wechat-frame': '微信主页',
  '/sandbox-desktop': '沙盒桌面',
  '/browser': '浏览器',
  '/llm-status': 'LLM Status',
  '/kanban': 'Kanban',
  '/calendar': 'Calendar',
  '/meetings': 'Meetings',
  '/yungu': '云谷小课堂',
  '/english': '英语学习中心',
  '/fine-tune': '训练场',
  '/usage': '模型用量',
  '/control': '控制台',
  '/opencode-usage': 'OpenCode 用量',
  '/monitor': '资源监控',
  '/mail': 'Mail',
  '/finance': 'Finance',
  '/habits': 'Habits',
  '/weight': 'Weight',
  '/vault': 'Vault',
  '/knowledge': 'Knowledge',
  '/read-later': 'Read Later',
  '/monitoring': 'Monitoring',
  '/settings': 'Settings',
};

function getPageTitle(pathname) {
  if (pathname === '/') return '工作台';
  for (const [prefix, title] of Object.entries(PAGE_TITLES)) {
    if (pathname.startsWith(prefix)) return title;
  }
  return 'WorkDash';
}

export default function Header() {
  const pathname = usePathname();
  const title = getPageTitle(pathname);
  const { setOpen, collapsed, setCollapsed } = useMobileNav();
  const isChatPage = pathname.startsWith('/chat');

  return (
    <header
      data-shell="header"
      className={cn(
        // 手机端不透明；桌面端也不再用 backdrop-blur —— v3 壳层底色本身
        // 完全不透明，毛玻璃只会让浏览器每帧重复模糊整块固定区域。
        // top 用 --chrome-top：iPhone PWA 下顶栏比状态栏上移一点（少让 12px）。
        'fixed left-0 right-0 z-50 flex h-[var(--header-height)] flex-col justify-center',
        'md:flex-row md:items-center md:justify-between md:gap-3 md:px-4',
        'top-[var(--chrome-top,0px)]',
        'bg-white md:bg-white/60 md:border-b md:border-black/[0.06]',
      )}
    >
      {/* 手机端第一行；桌面端 display:contents 让左右两组回到顶栏直接参与布局。 */}
      <div className="flex h-[52px] w-full shrink-0 items-center justify-between gap-2 px-3 md:contents">
        <div className="flex min-w-0 flex-1 items-center gap-2 md:flex-none md:gap-3">
          {/* Hamburger — mobile only */}
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden min-h-11 min-w-11 shrink-0"
            onClick={() => setOpen(true)}
            aria-label="Open navigation"
          >
            <Menu size={20} />
          </Button>

          <Button
            variant="ghost"
            size="icon"
            className="hidden min-h-11 min-w-11 shrink-0 md:inline-flex"
            onClick={() => setCollapsed((value) => !value)}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? (
              <PanelLeftOpen size={20} />
            ) : (
              <PanelLeftClose size={20} />
            )}
          </Button>

          <span className="min-w-0 truncate whitespace-nowrap text-sm font-medium text-[var(--text-secondary)]">
            {title}
          </span>
          {isChatPage ? (
            <div className="hidden items-center gap-1 md:flex">
              <Suspense fallback={null}>
                <ChatModeTabs />
              </Suspense>
              <ChatPanelToggles />
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium tabular-nums text-[var(--text-tertiary)] md:gap-2">
          {/* 顶栏单词卡很宽，窄屏会让标题和右侧操作溢出，只在桌面显示。 */}
          <div className="hidden lg:block">
            <HeaderWord />
          </div>
          <CommandPalette />
          <ThemeSwitcher />
          <MessageBell />
          <span className="hidden sm:inline">
            {new Date().toLocaleDateString(undefined, {
              month: 'short',
              day: 'numeric',
            })}
          </span>
          <span className="hidden sm:inline-flex">
            <NetworkStatusDot />
          </span>
        </div>
      </div>
      {isChatPage ? (
        // 手机端第二行：对话模式切换 + 面板开关。桌面端这些控件在标题右侧。
        <div className="flex h-11 w-full shrink-0 items-center justify-between gap-2 border-t border-black/[0.06] px-2 md:hidden">
          <Suspense fallback={null}>
            <ChatModeTabs />
          </Suspense>
          <ChatPanelToggles />
        </div>
      ) : null}
    </header>
  );
}
