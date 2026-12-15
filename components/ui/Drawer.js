'use client';

import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useNativeDialog } from './useNativeDialog';

const EXIT_MS = 180;

const WIDTHS = {
  sm: 'sm:w-[320px]',
  md: 'sm:w-[400px]',
  lg: 'sm:w-[480px]',
  xl: 'sm:w-[560px]',
};

/**
 * 侧边抽屉。全站唯一的抽屉实现 —— TaskDrawer / IdeaDrawer /
 * MeetingDrawer / ExternalEventDrawer 之前是四份逐字重复的实现，
 * 现在统一收到这里。差异只通过 props 表达，不再复制代码。
 *
 * 实现已迁到原生 <dialog> + showModal()：top layer、背景 inert、
 * Esc 走原生 cancel；滚动锁与进出场动画保持不变。
 *
 * 约定和 Dialog 一样：父组件必须常驻挂载，用 `open` 控制显隐，
 * 否则退场动画会被卸载吃掉。
 */
export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  header,
  headerActions,
  footer,
  children,
  side = 'right',
  size = 'md',
  className,
  bodyClassName,
}) {
  const [mounted, setMounted] = useState(false);
  const [leaving, setLeaving] = useState(false);

  // 同 Dialog：Esc 必须和遮罩/X 走同一条路，否则 Esc 会跳过退场动画。
  const handleCloseRef = useRef(null);
  handleCloseRef.current = () => {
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
    dismissible: true,
    onRequestClose: () => handleCloseRef.current(),
  });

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

  const sideClasses = {
    right: 'inset-y-0 right-0 border-l',
    left: 'inset-y-0 left-0 border-r',
    bottom: 'inset-x-0 bottom-0 border-t',
  }[side];

  // 手机竖屏：左右全高抽屉从日期栏下缘开始，内容不越过顶栏
  //（桌面 env()=0、header 高度不变，位置与原来完全一致）。
  const belowHeaderOnPortrait =
    'portrait:top-[calc(var(--header-height)+var(--chrome-top,0px))]';

  // 底部抽屉从下往上滑，左右抽屉从边缘滑入 —— 用同一个 overlay-panel 关键帧
  // 不够表达方向，这里按 side 换 translate 轴。
  const enterClass =
    side === 'bottom'
      ? '[animation-name:drawer-up]'
      : side === 'left'
        ? '[animation-name:drawer-in-left]'
        : 'animate-overlay-panel-in';
  const exitClass =
    side === 'bottom'
      ? '[animation-name:drawer-down]'
      : side === 'left'
        ? '[animation-name:drawer-out-left]'
        : 'animate-overlay-panel-out';

  return (
    <dialog
      ref={dialogRef}
      className="overlay-dialog"
      aria-label={typeof title === 'string' ? title : undefined}
    >
      <div
        className={cn(
          'fixed inset-0',
          leaving ? 'animate-overlay-scrim-out' : 'animate-overlay-scrim-in',
        )}
      >
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={handleClose}
          className="absolute inset-0 cursor-default bg-black/25 backdrop-blur-md"
        />
        <div
          tabIndex={-1}
          className={cn(
            'absolute flex flex-col material-float',
            'border-black/[0.08]',
            sideClasses,
            side !== 'bottom' && belowHeaderOnPortrait,
            side === 'bottom' ? 'max-h-[85dvh] rounded-t-2xl' : 'w-full h-full',
            side !== 'bottom' && WIDTHS[size],
            // motion-reduce:animate-none 是必须的，不能只靠 motion-safe 改时长：
            // left/bottom 两个方向用的是 [animation-name:...]，motion-safe 只覆盖
            // duration，用户开了「减弱动态」之后动画照跑不误（只是时长没变）。
            // animate-none 直接把 animation 整个置空，任何方向都盖得住。
            'motion-safe:[animation-duration:var(--motion-base)]',
            'motion-reduce:animate-none',
            leaving ? exitClass : enterClass,
            className,
          )}
        >
          {(title || headerActions || onClose) && (
            <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[color:color-mix(in_srgb,var(--outline)_12%,transparent)] px-5 py-4">
              <div className="min-w-0 flex-1">
                {title && (
                  <h2 className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)]">
                    {title}
                  </h2>
                )}
                {subtitle && (
                  <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                    {subtitle}
                  </p>
                )}
                {header}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {headerActions}
                {onClose && (
                  <button
                    type="button"
                    onClick={handleClose}
                    aria-label="Close panel"
                    className="rounded-lg p-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                  >
                    <X size={16} />
                  </button>
                )}
              </div>
            </div>
          )}
          <div className={cn('min-h-0 flex-1 overflow-y-auto', bodyClassName)}>
            {children}
          </div>
          {footer && (
            <div className="shrink-0 border-t border-[color:color-mix(in_srgb,var(--outline)_12%,transparent)] bg-[var(--surface-container-low)] px-5 py-3.5">
              {footer}
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
