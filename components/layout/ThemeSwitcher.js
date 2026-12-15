'use client';

import { useEffect } from 'react';
import { Moon, Sun } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { setV3Theme, useV3Theme } from '@/lib/v3Theme';

/**
 * v3 配色切换：日式浅色（默认）↔ 深空。
 */
export default function ThemeSwitcher() {
  const theme = useV3Theme();

  const isLight = theme === 'light';
  const next = isLight ? '深空' : '日式浅色';

  /* 静态页面 hydration 时 React 会把 <html data-v3theme> 重置回服务端
     快照值（light），导致深空主题在首页失效。挂载后再按 localStorage
     同步一次，保证刷新后主题与用户选择一致。 */
  useEffect(() => {
    try {
      const saved =
        window.localStorage.getItem('wd-v3-theme') === 'dark'
          ? 'dark'
          : 'light';
      if (document.documentElement.dataset.v3theme !== saved) {
        setV3Theme(saved);
      }
    } catch {
      /* localStorage 不可用时保持服务端快照 */
    }
  }, []);

  /* 和 UI 切换同理：按 DOM 上的真实配色切换，避免 React 快照滞后时点击无效。 */
  const toggle = () => {
    const liveLight = document.documentElement.dataset.v3theme !== 'dark';
    setV3Theme(liveLight ? 'dark' : 'light');
  };

  return (
    <Button
      variant="ghost"
      size="icon"
      className="shrink-0"
      onClick={toggle}
      aria-label={`配色：${isLight ? '日式浅色' : '深空'}，点击切换到${next}`}
      title={`配色：${isLight ? '日式浅色' : '深空'}（点击切换到${next}）`}
    >
      {isLight ? <Sun size={18} /> : <Moon size={18} />}
    </Button>
  );
}
