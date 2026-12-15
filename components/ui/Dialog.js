'use client';

import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useNativeDialog } from './useNativeDialog';

const EXIT_MS = 180;

/**
 * 模态对话框。全站统一这一套：遮罩淡入淡出、面板缩放入场、Esc 关闭、
 * 背景滚动锁、焦点归还。
 *
 * 实现已迁到原生 <dialog> + showModal()：
 * - 浮层进入浏览器 top layer，背景自动 inert，不再需要手写焦点圈定；
 * - Esc 走原生 cancel 事件，和 X / 遮罩点击共用同一条关闭路径；
 * - 仍保留原来的进出场动画与滚动锁。
 *
 * 关键约定：父组件必须常驻挂载本组件，用 `open` 控制显隐。
 * 如果父组件写 `{cond && <Dialog open />}`，cond 一变 false 组件直接
 * 卸载，退场动画就没了 —— 元素会凭空消失。
 */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
  dismissible = true,
  className,
}) {
  const [mounted, setMounted] = useState(false);
  const [leaving, setLeaving] = useState(false);

  // 关闭时先播退场，播完再通知父组件真正卸载。
  // Esc / 遮罩点击 / X 都走这一条路，保证三种关闭方式表现一致。
  const handleCloseRef = useRef(null);
  handleCloseRef.current = () => {
    if (!dismissible) return;
    setLeaving(true);
    setTimeout(() => {
      setLeaving(false);
      setMounted(false);
      onClose?.();
    }, EXIT_MS);
  };

  const dialogRef = useNativeDialog({
    open,
    mounted,
    leaving,
    dismissible,
    onRequestClose: () => handleCloseRef.current(),
  });

  // 挂载延后一帧，避免 SSR 阶段没有 document
  useEffect(() => {
    if (!open) return undefined;
    setMounted(true);
    setLeaving(false);
    return undefined;
  }, [open]);

  // 父组件把 open 置 false 时，同样要播退场再卸载。
  useEffect(() => {
    if (open || !mounted) return undefined;
    setLeaving(true);
    const timer = setTimeout(() => {
      setLeaving(false);
      setMounted(false);
    }, EXIT_MS);
    return () => clearTimeout(timer);
  }, [open, mounted]);

  const handleClose = () => handleCloseRef.current();

  if (!mounted || typeof document === 'undefined') return null;

  const widths = {
    sm: 'max-w-sm',
    md: 'max-w-lg',
    lg: 'max-w-2xl',
    xl: 'max-w-4xl',
  };

  return (
    <dialog
      ref={dialogRef}
      className="overlay-dialog"
      aria-label={typeof title === 'string' ? title : undefined}
    >
      <div
        className={cn(
          'fixed inset-0 flex items-center justify-center p-4',
          leaving ? 'animate-overlay-scrim-out' : 'animate-overlay-scrim-in',
        )}
      >
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={handleClose}
          className="absolute inset-0 cursor-default bg-black/30 backdrop-blur-md"
        />
        <div
          tabIndex={-1}
          className={cn(
            'relative flex max-h-[85dvh] w-full flex-col overflow-hidden rounded-2xl',
            'material-float border border-black/[0.08]',
            widths[size],
            leaving ? 'animate-overlay-panel-out' : 'animate-overlay-panel-in',
            className,
          )}
        >
          {(title || dismissible) && (
            <div className="flex shrink-0 items-start justify-between gap-4 px-5 pt-5">
              <div className="min-w-0">
                {title && (
                  <h2 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
                    {title}
                  </h2>
                )}
                {description && (
                  <p className="mt-1 text-sm leading-relaxed text-[var(--text-secondary)]">
                    {description}
                  </p>
                )}
              </div>
              {dismissible && (
                <button
                  type="button"
                  onClick={handleClose}
                  aria-label="Close dialog"
                  className="-mr-1 -mt-1 shrink-0 rounded-lg p-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                >
                  <X size={16} />
                </button>
              )}
            </div>
          )}
          {children && (
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              {children}
            </div>
          )}
          {footer && (
            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[color:color-mix(in_srgb,var(--outline)_12%,transparent)] bg-[var(--surface-container-low)] px-5 py-3.5">
              {footer}
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
