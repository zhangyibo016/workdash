'use client';

import { useEffect, useRef } from 'react';

const FOCUSABLE =
  'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

let scrollLockCount = 0;
let savedScrollY = 0;

/**
 * 浮层共用的三个副作用，Drawer 和 Dialog 都调它。
 * 以前每个抽屉各抄一份，抄漏的地方就变成「Esc 关不掉」「背景还能滚」。
 * 集中放在这里，行为统一，改一处全体生效。
 */
export function useOverlay({
  open,
  onClose,
  initialFocusRef,
  restoreFocus = true,
}) {
  const panelRef = useRef(null);
  const previouslyFocused = useRef(null);

  // Esc 关闭。没传 onClose 就不注册 —— 写操作闸门那种「必须明确选择」的
  // 弹窗不能让 Esc 顺带把监听器也吃掉，否则会连带拦住页面里其它 Esc 逻辑。
  useEffect(() => {
    if (!open || !onClose) return undefined;
    const handleKey = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose?.();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  // 背景滚动锁。用计数而不是布尔，因为抽屉叠抽屉时不能提前解锁。
  useEffect(() => {
    if (!open) return undefined;
    if (scrollLockCount === 0) {
      savedScrollY = window.scrollY;
      // 用 padding 补滚动条宽度，否则锁滚动瞬间页面会横向抖一下
      const scrollbarWidth =
        window.innerWidth - document.documentElement.clientWidth;
      document.body.style.overflow = 'hidden';
      if (scrollbarWidth > 0)
        document.body.style.paddingRight = `${scrollbarWidth}px`;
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
  }, [open]);

  // 焦点：进来时移进浮层，走 Tab 循环，出时还给触发元素
  useEffect(() => {
    if (!open) return undefined;
    previouslyFocused.current = document.activeElement;

    const focusTarget = initialFocusRef?.current || panelRef.current;
    if (focusTarget) {
      // 下一帧再聚焦，避免和入场动画抢同一帧导致闪烁
      requestAnimationFrame(() => focusTarget.focus({ preventScroll: true }));
    }

    const handleTab = (event) => {
      if (event.key !== 'Tab' || !panelRef.current) return;
      const items = [...panelRef.current.querySelectorAll(FOCUSABLE)].filter(
        (el) => el.offsetParent !== null,
      );
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const panel = panelRef.current;
    panel?.addEventListener('keydown', handleTab);
    return () => {
      panel?.removeEventListener('keydown', handleTab);
      if (restoreFocus) {
        const target = previouslyFocused.current;
        if (
          target &&
          typeof target.focus === 'function' &&
          document.contains(target)
        ) {
          target.focus({ preventScroll: true });
        }
      }
    };
  }, [open, initialFocusRef, restoreFocus]);

  return panelRef;
}
