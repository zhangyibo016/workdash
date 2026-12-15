'use client';

import { useEffect, useRef } from 'react';

/**
 * 给容器内的 `.reveal` 元素挂 IntersectionObserver。
 * 进入视口加 `is-in`，离开视口移除——再次进入可重新触发（不一次性播放）。
 * `prefers-reduced-motion` 下由 CSS 直接显示终态。
 */
export function useReveal() {
  const ref = useRef(null);

  useEffect(() => {
    const root = ref.current;
    if (!root || typeof IntersectionObserver === 'undefined') return undefined;

    const elements = root.querySelectorAll('.reveal');
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) entry.target.classList.add('is-in');
          else entry.target.classList.remove('is-in');
        });
      },
      { threshold: 0.15, rootMargin: '0px 0px -8% 0px' },
    );

    elements.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, []);

  return ref;
}
