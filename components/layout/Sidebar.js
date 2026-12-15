'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import {
  BarChart3,
  Bird,
  Bot,
  BookOpen,
  Calendar,
  Code2,
  Columns3,
  Cpu,
  FlaskConical,
  FolderKanban,
  Globe,
  GraduationCap,
  HardDrive,
  Languages,
  LayoutGrid,
  Mail,
  MessageSquare,
  MessagesSquare,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Radar,
  ScrollText,
  Settings,
  Sliders,
  SquareTerminal,
  X,
  Zap,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { getOpencodeFrameUrl } from '@/lib/opencodeFrameUrl';
import { cn } from '@/lib/utils';
import { useMobileNav } from './MobileNavContext';

const NAV_ITEMS = [
  { href: '/chat', label: 'Chat', icon: MessagesSquare },
  { href: '/chatgpt', label: 'ChatGPT', icon: Bot },
  { href: '/bili', label: '学习', icon: GraduationCap },
  { href: '/dingtalk-monitor', label: '消息监控', icon: Radar },
  {
    href: '/opencode-frame',
    label: 'OpenCode',
    icon: Code2,
    requiresOpencode: true,
  },
  { href: '/terminal', label: 'Terminal', icon: SquareTerminal },
  { href: '/projects', label: 'Projects', icon: FolderKanban },
  { href: '/calendar', label: 'Calendar', icon: Calendar },
  { href: '/kanban', label: 'Kanban', icon: Columns3 },
  { href: '/meetings', label: 'Meetings', icon: MessageSquare },
  { href: '/mail', label: 'Mail', icon: Mail },
  { href: '/yungu', label: '云谷小课堂', icon: BookOpen },
  { href: '/english', label: '英语学习中心', icon: Languages },
  { href: '/transcript-center', label: '纪要中心', icon: ScrollText },
  { href: '/browser', label: '浏览器', icon: Globe },
  { href: '/sandbox-desktop', label: '沙盒桌面', icon: Monitor },
  { href: '/fine-tune', label: '训练场', icon: FlaskConical },
  { href: '/usage', label: '模型用量', icon: BarChart3 },
  { href: '/monitor', label: '资源监控', icon: Cpu },
  { href: '/files', label: 'Files', icon: HardDrive },
  { href: '/settings', label: 'Settings', icon: Settings },
  { href: '/control', label: '控制台', icon: Sliders },
  // Hermes admin runs inside the WorkDash shell so navigation stays available.
  { href: '/hermes-frame', label: 'Hermes Admin', icon: Bot },
  { href: '/magpie', label: 'Magpie 网关', icon: Bird },
];

/** 工作台首页入口。 */
const HOME_ITEM = { href: '/', label: '工作台首页', icon: LayoutGrid };

export default function Sidebar() {
  const pathname = usePathname();
  const {
    open: mobileOpen,
    setOpen: setMobileOpen,
    collapsed,
    setCollapsed,
  } = useMobileNav();

  // Close drawer on route change
  useEffect(() => {
    setMobileOpen(false);
  }, [pathname, setMobileOpen]);

  // Lock body scroll when mobile drawer is open
  useEffect(() => {
    if (mobileOpen) {
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = '';
      };
    }
  }, [mobileOpen]);

  const isActive = (href) =>
    href === '/' ? pathname === '/' : pathname.startsWith(href);

  const availableItems = NAV_ITEMS.filter(
    (item) =>
      !item.requiresOpencode ||
      Boolean(getOpencodeFrameUrl(process.env.NEXT_PUBLIC_OPENCODE_URL)),
  );

  const renderItem = (item) => (
    <li key={item.href}>
      {item.external ? (
        <a
          href={item.href}
          title={collapsed ? item.label : undefined}
          className={cn(
            'flex items-center gap-3 rounded-[10px] px-3 py-2.5 text-[var(--text-secondary)] transition-all duration-200',
            'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            'min-h-[40px] touch-manipulation',
            collapsed && 'md:justify-center md:px-0',
            isActive(item.href) &&
              'bg-[var(--accent-muted)] font-medium text-[var(--accent)]',
          )}
        >
          <item.icon size={18} className="shrink-0" />
          <span className={cn('flex-1', collapsed && 'md:hidden')}>
            {item.label}
          </span>
        </a>
      ) : (
        <Link
          href={item.href}
          title={collapsed ? item.label : undefined}
          onClick={
            item.href === '/hermes-frame' ||
            item.href === '/opencode-frame' ||
            item.href === '/wechat-frame' ||
            item.href === '/magpie'
              ? () => {
                  try {
                    sessionStorage.setItem(
                      item.href === '/hermes-frame'
                        ? 'personaldash.hermes.returnTo'
                        : item.href === '/wechat-frame'
                          ? 'personaldash.wechat.returnTo'
                          : item.href === '/magpie'
                            ? 'personaldash.magpie.returnTo'
                            : 'personaldash.opencode.returnTo',
                      `${pathname}${window.location.search}`,
                    );
                  } catch {
                    // Navigation still works when session storage is unavailable.
                  }
                }
              : undefined
          }
          className={cn(
            'flex items-center gap-3 rounded-[10px] px-3 py-2.5 text-[var(--text-secondary)] transition-all duration-200',
            'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            'min-h-[40px] touch-manipulation',
            collapsed && 'md:justify-center md:px-0',
            isActive(item.href) &&
              'bg-[var(--accent-muted)] font-medium text-[var(--accent)]',
          )}
        >
          <item.icon size={18} className="shrink-0" />
          <span className={cn('flex-1', collapsed && 'md:hidden')}>
            {item.label}
          </span>
        </Link>
      )}
    </li>
  );

  return (
    <>
      {/* Backdrop — mobile only */}
      {mobileOpen && (
        <button
          className="fixed inset-0 z-[45] bg-black/40 md:hidden"
          onClick={() => setMobileOpen(false)}
          aria-label="Close navigation"
        />
      )}

      <nav
        aria-label="Main navigation"
        data-shell="sidebar"
        data-nav="v3"
        className={cn(
          // Base: fixed column with transition
          'fixed left-0 z-[48] flex flex-col bg-white',
          // 桌面端：不透明浅色侧栏（v3 壳层不用毛玻璃，避免每帧重复模糊固定区域）
          'md:bg-white/60 md:border-r md:border-black/[0.06]',
          // Mobile: full height from top, slide over header, sidebar-width
          // Mobile: 从顶栏下缘开始，关按钮等内容不越过顶栏
          'top-[calc(var(--header-height)+var(--chrome-top,0px))] h-[calc(100dvh-var(--header-height)-var(--chrome-top,0px))] w-[var(--sidebar-width)] px-3 py-4',
          // md+: positioned below header, always visible, standard sidebar
          'md:top-[var(--header-height)] md:h-[calc(100vh-var(--header-height))]',
          collapsed && 'md:px-3',
          mobileOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0',
        )}
      >
        {/* Drawer header (mobile: close button; desktop: hidden close, just logo) */}
        <div className={cn('mb-5', collapsed && 'md:px-0')}>
          <div
            className={cn(
              'flex items-center gap-3',
              collapsed && 'md:justify-center',
            )}
          >
            <Link
              href="/"
              className={cn(
                'flex min-w-0 items-center gap-3',
                collapsed && 'md:justify-center',
              )}
              aria-label="工作台首页"
            >
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-[#1d1d1f] text-white shadow-[var(--shadow-sm)]">
                <Zap size={18} />
              </div>
              <div className={cn('flex-1', collapsed && 'md:hidden')}>
                <h2 className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
                  WorkDash
                </h2>
                <p className="text-[0.6875rem] font-semibold uppercase tracking-[0.05em] text-[var(--text-tertiary)]">
                  Workspace
                </p>
              </div>
            </Link>
            {/* Close button inside drawer — mobile only */}
            <Button
              variant="ghost"
              size="icon"
              className="md:hidden min-h-11 min-w-11 shrink-0"
              onClick={() => setMobileOpen(false)}
              aria-label="Close navigation"
            >
              <X size={18} />
            </Button>
          </div>
        </div>

        <div
          className="no-scrollbar flex-1 overflow-y-auto text-sm font-medium"
          data-scroll-region
        >
          <ul className="flex flex-col gap-1">
            {[HOME_ITEM, ...availableItems].map(renderItem)}
          </ul>
        </div>

        <div className="hidden pt-4 md:flex md:justify-center">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setCollapsed((value) => !value)}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? (
              <PanelLeftOpen size={18} />
            ) : (
              <PanelLeftClose size={18} />
            )}
          </Button>
        </div>

        <div
          className={cn(
            'mt-auto border-t border-[color:color-mix(in_srgb,var(--outline-variant)_15%,transparent)] pt-6 sidebar-safe-bottom',
            collapsed && 'md:items-center',
          )}
        />
      </nav>
    </>
  );
}
