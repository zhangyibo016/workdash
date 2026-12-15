'use client';

import { WifiOff } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * 一枚 chip 说清「跑在哪个模型上 + 现在连不连得上」，不再散成三处。
 *
 * 之前这三件事分别落在 Transcript 标题栏（model · connectionState）、
 * 顶部工具栏（Online 圆点 + 文字）、Composer 状态条（Offline 提示）里。
 * 同一屏三个位置各说一半，而且会互相矛盾：工具栏那个 Online 只看
 * navigator.onLine，网线插着但网关连不上时它照样绿着。
 *
 * 现在唯一的真相是网关连接状态，网络只作为叠加信息：
 *   连接正常 + 在线   → 绿点，tooltip 里带模型
 *   连接正常 + 离线   → 灰点 + WifiOff（网络问题，不是 Hermes 的问题）
 *   连接异常          → 红点，tooltip 说明在重连
 *
 * 浏览器断网时模型名本身仍然有意义 —— 用户要知道「我刚才那条是哪个模型回的」，
 * 所以模型名始终显示，只有圆点和 tooltip 变。
 */

const CONNECTION = {
  open: {
    dot: 'bg-[var(--success)]',
    text: 'text-[var(--text-secondary)]',
    label: 'Connected',
    detail: 'Gateway connected',
  },
  connecting: {
    dot: 'bg-[var(--priority-medium)] animate-pulse',
    text: 'text-[var(--text-secondary)]',
    label: 'Connecting',
    detail: 'Connecting to gateway',
  },
  closed: {
    dot: 'bg-[var(--text-tertiary)]',
    text: 'text-[var(--text-muted)]',
    label: 'Disconnected',
    detail: 'Gateway disconnected, reconnecting',
  },
  error: {
    dot: 'bg-[var(--error)]',
    text: 'text-[var(--error)]',
    label: 'Connection error',
    detail: 'Gateway connection error, retrying',
  },
  idle: {
    dot: 'bg-[var(--text-tertiary)]',
    text: 'text-[var(--text-muted)]',
    label: 'Not connected',
    detail: 'Gateway not connected yet',
  },
};

export default function StatusChip({
  model,
  connectionState = 'idle',
  isOnline = true,
  compact = false,
  className,
}) {
  const state = CONNECTION[connectionState] || CONNECTION.idle;
  // 网关状态优先：断网时 connecting/closed 才是真正的解释，Online 不是。
  const offline = !isOnline;

  const modelLabel = model || 'model unset';
  const title = offline
    ? `${modelLabel} — offline, showing cached data`
    : `${modelLabel} — ${state.detail}`;

  return (
    <span
      className={cn(
        'inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full bg-[var(--surface-container-high)]/70 px-2 py-0.5 text-xs',
        offline ? 'text-[var(--text-muted)]' : state.text,
        className,
      )}
      title={title}
    >
      <span className="relative flex h-1.5 w-1.5 shrink-0">
        {offline || connectionState === 'open' ? null : (
          <span
            className={cn(
              'absolute inline-flex h-full w-full animate-ping rounded-full opacity-60',
              state.dot,
            )}
          />
        )}
        <span
          className={cn(
            'relative inline-flex h-1.5 w-1.5 rounded-full',
            state.dot,
          )}
        />
      </span>
      <span className={cn('truncate', compact && 'max-w-[7rem]')}>
        {modelLabel}
      </span>
      {offline ? <WifiOff size={12} className="shrink-0" /> : null}
      <span className="sr-only">{offline ? 'Offline' : state.label}</span>
    </span>
  );
}
