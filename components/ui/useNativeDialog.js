'use client';

import { useEffect, useRef } from 'react';

/**
 * 原生 <dialog> 的共享行为层。
 *
 * 目的：把全站浮层从「手搓 fixed 遮罩 + z-index + 焦点圈定」迁到浏览器
 * top layer。showModal() 自带背景 inert、焦点圈定、Esc 取消语义，
 * 不再需要手写 Tab 循环，也不会再有 z-index 战争。
 *
 * 保留原有体验：
 * - 进/退场动画仍由调用方通过 leaving 状态控制；
 * - 背景滚动仍然锁住（原生 dialog 不会自动锁 body）；
 * - 关闭后焦点归还到打开前的元素。
 */

let scrollLockCount = 0;
let savedScrollY = 0;

export function useNativeDialog({
  open,
  mounted,
  leaving = false,
  dismissible = true,
  onRequestClose,
  restoreFocus = true,
}) {
  const dialogRef = useRef(null);
  const previouslyFocused = useRef(null);

  // showModal 必须在 dialog 已挂载后调用；退场期间保持打开，动画播完
  // 由调用方卸载，dialog 会随 DOM 移除自动退出 top layer。
  useEffect(() => {
    if (!mounted || !open || leaving) return;
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;

    previouslyFocused.current = document.activeElement;
    try {
      dialog.showModal();
    } catch {
      // 已经是 open 状态或浏览器拒绝时，退回普通 open。
      dialog.setAttribute('open', '');
    }
  }, [mounted, open, leaving]);

  // Esc 走原生 cancel 事件，和 X / 遮罩点击共用同一条关闭路径。
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    const handleCancel = (event) => {
      event.preventDefault();
      if (dismissible) onRequestClose?.();
    };
    dialog.addEventListener('cancel', handleCancel);
    return () => dialog.removeEventListener('cancel', handleCancel);
  }, [dismissible, onRequestClose]);

  // 背景滚动锁：原生 dialog 只隔离交互，不阻止 body 滚动。
  // 锁跟随 mounted 而不是 open：退场动画播放期间浮层仍然存在，
  // 提前解锁会让背景在动画中可滚动。
  useEffect(() => {
    if (!mounted) return undefined;
    if (scrollLockCount === 0) {
      savedScrollY = window.scrollY;
      const scrollbarWidth =
        window.innerWidth - document.documentElement.clientWidth;
      document.body.style.overflow = 'hidden';
      if (scrollbarWidth > 0) {
        document.body.style.paddingRight = `${scrollbarWidth}px`;
      }
    }
    scrollLockCount += 1;
    return () => {
      scrollLockCount -= 1;
      if (scrollLockCount <= 0) {
        scrollLockCount = 0;
        document.body.style.overflow = '';
        document.body.style.paddingRight = '';
        window.scrollTo(0, savedScrollY);
      }
    };
  }, [mounted]);

  // Dialog / Drawer 组件本身常驻，只有内部的 <dialog> 在 mounted=false
  // 时被移除。所以焦点归还不能挂在 hook 卸载上，要盯 mounted 的下降沿：
  // 元素已经离开 top layer、背景不再 inert 之后，再把焦点还给触发器。
  const wasMounted = useRef(false);
  useEffect(() => {
    if (mounted) {
      wasMounted.current = true;
      return undefined;
    }
    if (!wasMounted.current) return undefined;
    wasMounted.current = false;
    if (!restoreFocus) return undefined;

    const target = previouslyFocused.current;
    if (
      !target ||
      typeof target.focus !== 'function' ||
      !document.contains(target)
    ) {
      return undefined;
    }

    const timer = setTimeout(() => {
      if (document.contains(target)) {
        target.focus({ preventScroll: true });
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [mounted, restoreFocus]);

  // 叶子浮层（Lightbox / 预览抽屉）会在关闭时整组件卸载，没有 mounted
  // 下降沿可监听，这里补一条卸载兜底；对常驻的 Dialog / Drawer 无副作用。
  useEffect(
    () => () => {
      if (!restoreFocus) return;
      const target = previouslyFocused.current;
      if (
        target &&
        typeof target.focus === 'function' &&
        document.contains(target)
      ) {
        setTimeout(() => {
          if (document.contains(target)) target.focus({ preventScroll: true });
        }, 0);
      }
    },
    [restoreFocus],
  );

  return dialogRef;
}
