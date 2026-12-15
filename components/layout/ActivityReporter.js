'use client';

import { useEffect } from 'react';

/**
 * 只在真实操作（点击 / 键盘 / 触摸）时上报一次，最多 10 秒一次。
 * 没有定时器、没有轮询：用户不动就完全不发请求。
 *
 * Hermes 完成提醒靠它判断「完成后 20 秒内用户是否就在 WorkDash 前面」。
 */
export default function ActivityReporter() {
  useEffect(() => {
    let lastSent = 0;

    const report = () => {
      const now = Date.now();
      if (now - lastSent < 10_000) return;
      lastSent = now;
      fetch('/api/activity', {
        method: 'POST',
        keepalive: true,
        cache: 'no-store',
      }).catch(() => {});
    };

    window.addEventListener('pointerdown', report, { passive: true, capture: true });
    window.addEventListener('keydown', report, { passive: true, capture: true });
    window.addEventListener('touchstart', report, { passive: true, capture: true });

    return () => {
      window.removeEventListener('pointerdown', report, { capture: true });
      window.removeEventListener('keydown', report, { capture: true });
      window.removeEventListener('touchstart', report, { capture: true });
    };
  }, []);

  return null;
}
