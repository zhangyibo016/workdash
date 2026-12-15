'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Search } from 'lucide-react';
import { useNativeDialog } from '@/components/ui/useNativeDialog';

/**
 * v3 工作台的命令面板（⌘K / Ctrl+K）。
 * 支持：模糊筛选、↑↓ 选择、Enter 跳转、Esc 关闭。
 */
const ROUTES = [
  {
    href: '/',
    label: '工作台首页',
    group: '概览',
    keywords: 'home overview 工作台',
  },
  {
    href: '/kanban',
    label: 'Kanban 看板',
    group: '调度',
    keywords: 'kanban 待办 看板',
  },
  {
    href: '/projects',
    label: 'Projects 项目',
    group: '调度',
    keywords: 'projects 项目',
  },
  {
    href: '/calendar',
    label: 'Calendar 日历',
    group: '调度',
    keywords: 'calendar 日历 日程',
  },
  {
    href: '/meetings',
    label: 'Meetings 会议',
    group: '调度',
    keywords: 'meetings 会议 纪要',
  },
  { href: '/chat', label: 'Chat 对话', group: '沟通', keywords: 'chat 对话' },
  { href: '/mail', label: 'Mail 邮件', group: '沟通', keywords: 'mail 邮件' },
  {
    href: '/dingtalk-monitor',
    label: '消息监控',
    group: '沟通',
    keywords: 'dingtalk 钉钉 消息',
  },
  { href: '/chatgpt', label: 'ChatGPT', group: '沟通', keywords: 'chatgpt' },
  {
    href: '/opencode-frame',
    label: 'OpenCode',
    group: '创作',
    keywords: 'opencode code',
  },
  {
    href: '/terminal',
    label: 'Terminal 终端',
    group: '创作',
    keywords: 'terminal 终端 shell',
  },
  {
    href: '/browser',
    label: '浏览器',
    group: '创作',
    keywords: 'browser 浏览器',
  },
  { href: '/bili', label: '哔哩哔哩', group: '创作', keywords: 'bili b站' },
  {
    href: '/english',
    label: '英语学习中心',
    group: '学习',
    keywords: 'english 英语',
  },
  {
    href: '/yungu',
    label: '云谷小课堂',
    group: '学习',
    keywords: 'yungu 云谷',
  },
  {
    href: '/gitlab',
    label: 'GitLab',
    group: '运维',
    keywords: 'gitlab 流水线 mr issue',
  },
  {
    href: '/fine-tune',
    label: '训练场',
    group: '运维',
    keywords: 'fine-tune 训练 微调',
  },
  {
    href: '/usage',
    label: '模型用量',
    group: '运维',
    keywords: 'usage 用量 预算',
  },
  {
    href: '/opencode-usage',
    label: 'OpenCode 用量',
    group: '运维',
    keywords: 'opencode usage',
  },
  {
    href: '/monitor',
    label: '资源监控',
    group: '运维',
    keywords: 'monitor 监控 cpu 内存',
  },
  {
    href: '/control',
    label: '控制台',
    group: '运维',
    keywords: 'control 控制台',
  },
  {
    href: '/magpie',
    label: 'Magpie 网关',
    group: '运维',
    keywords: 'magpie 网关 模型 路由 provider 供应商 gateway',
  },
  {
    href: '/files',
    label: 'Files 文件',
    group: '运维',
    keywords: 'files 文件',
  },
  {
    href: '/settings',
    label: 'Settings 设置',
    group: '运维',
    keywords: 'settings 设置',
  },
];

export default function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef(null);
  const dialogRef = useNativeDialog({
    open,
    mounted: open,
    onRequestClose: () => setOpen(false),
  });

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ROUTES;
    return ROUTES.filter((r) =>
      `${r.label} ${r.group} ${r.keywords} ${r.href}`.toLowerCase().includes(q),
    );
  }, [query]);

  useEffect(() => {
    const onKey = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActive(0);
      const t = setTimeout(() => inputRef.current?.focus(), 20);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  const go = (href) => {
    setOpen(false);
    router.push(href);
  };

  const onKeyDown = (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((i) => Math.min(i + 1, results.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === 'Enter' && results[active]) {
      event.preventDefault();
      go(results[active].href);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="打开命令面板（⌘K）"
        title="搜索与跳转（⌘K）"
        className="flex h-9 min-w-9 items-center justify-center gap-2 rounded-[10px] px-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <Search size={18} />
      </button>

      {open && (
        <dialog
          ref={dialogRef}
          className="overlay-dialog"
          aria-label="命令面板"
        >
          <div
            className="fixed inset-0 flex items-start justify-center bg-black/40 px-4 pt-[12vh]"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setOpen(false);
            }}
          >
            <div className="w-full max-w-lg overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-card)] shadow-[var(--shadow-xl)]">
              <div className="flex items-center gap-2 border-b border-[var(--border)] px-3">
                <Search
                  size={16}
                  className="shrink-0 text-[var(--text-tertiary)]"
                />
                <input
                  ref={inputRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={onKeyDown}
                  placeholder="跳转到页面…"
                  className="h-11 flex-1 bg-transparent text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-tertiary)]"
                />
                <kbd className="hidden rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-tertiary)] sm:block">
                  ESC
                </kbd>
              </div>
              <ul className="max-h-[50vh] overflow-y-auto p-1.5">
                {results.length === 0 ? (
                  <li className="px-3 py-6 text-center text-sm text-[var(--text-tertiary)]">
                    没有匹配项
                  </li>
                ) : (
                  results.map((item, index) => (
                    <li key={item.href}>
                      <button
                        type="button"
                        onMouseEnter={() => setActive(index)}
                        onClick={() => go(item.href)}
                        className={
                          index === active
                            ? 'flex w-full items-center justify-between gap-3 rounded-lg bg-[var(--accent-muted)] px-3 py-2 text-left'
                            : 'flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left hover:bg-[var(--bg-tertiary)]'
                        }
                      >
                        <span className="truncate text-sm text-[var(--text-primary)]">
                          {item.label}
                        </span>
                        <span className="shrink-0 text-[0.625rem] text-[var(--text-tertiary)]">
                          {item.group}
                        </span>
                      </button>
                    </li>
                  ))
                )}
              </ul>
            </div>
          </div>
        </dialog>
      )}
    </>
  );
}
