'use client';

import React from 'react';
import { cn } from '@/lib/utils';

/**
 * 空态 / 错误态 / 无结果态。全站原本有三种写法：手写 skeleton、
 * 一句「加载中…」、以及一个根本不存在的 .kanban-error 类名（导致报错时
 * 页面显示裸文字，和正常态毫无区别）。现在统一到这里。
 *
 * 区别在于要回答的问题不同：
 *   EmptyState  「本来就没有东西」→ 给一个下一步的按钮
 *   NoResults   「有东西但被筛掉了」→ 说清是筛选导致的，并给清除筛选
 *   ErrorState  「出错了」         → 说清发生了什么，并给重试
 */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  tone = 'neutral',
  className,
  compact = false,
}) {
  const tones = {
    neutral: 'text-[var(--text-muted)] bg-[var(--surface-container-low)]',
    accent: 'text-[var(--accent)] bg-[var(--accent-muted)]',
    error:
      'text-[var(--error)] bg-[color:color-mix(in_srgb,var(--error)_12%,transparent)]',
  };

  return (
    <div
      className={cn(
        'animate-rise-in flex flex-col items-center justify-center rounded-xl border border-dashed',
        'border-[color:color-mix(in_srgb,var(--outline)_18%,transparent)] text-center',
        compact ? 'gap-2 px-4 py-6' : 'gap-3 px-6 py-12',
        className,
      )}
    >
      {Icon && (
        <span
          className={cn(
            'flex items-center justify-center rounded-full',
            compact ? 'h-8 w-8' : 'h-11 w-11',
            tones[tone],
          )}
          aria-hidden="true"
        >
          <Icon size={compact ? 15 : 20} />
        </span>
      )}
      <div className={compact ? 'space-y-0.5' : 'space-y-1'}>
        <p
          className={cn(
            'font-medium text-[var(--text-primary)]',
            compact ? 'text-xs' : 'text-sm',
          )}
        >
          {title}
        </p>
        {description && (
          <p
            className={cn(
              'mx-auto max-w-sm leading-relaxed text-[var(--text-secondary)]',
              compact ? 'text-[0.6875rem]' : 'text-xs',
            )}
          >
            {description}
          </p>
        )}
      </div>
      {action}
    </div>
  );
}

export function NoResults({ onClear, what = '结果', className, ...props }) {
  return (
    <EmptyState
      title={`没有符合条件的${what}`}
      description="当前筛选条件下没有任何内容，清除筛选就能看到全部。"
      action={
        onClear && (
          <button
            type="button"
            onClick={onClear}
            className="rounded-lg border border-[color:color-mix(in_srgb,var(--outline)_22%,transparent)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-container-high)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
          >
            清除筛选
          </button>
        )
      }
      className={className}
      {...props}
    />
  );
}

export function ErrorState({
  title = '加载失败',
  description,
  onRetry,
  className,
  ...props
}) {
  return (
    <EmptyState
      tone="error"
      title={title}
      description={description || '数据没能加载出来，请稍后重试。'}
      action={
        onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="rounded-lg border border-[color:color-mix(in_srgb,var(--error)_35%,transparent)] px-3 py-1.5 text-xs font-medium text-[var(--error)] transition-colors hover:bg-[color:color-mix(in_srgb,var(--error)_12%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--error)]"
          >
            重试
          </button>
        )
      }
      className={className}
      {...props}
    />
  );
}
