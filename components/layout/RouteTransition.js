'use client';

import { usePathname } from 'next/navigation';

/**
 * 路由内容入场。给内容容器挂 pathname key，路由一变就重建节点，
 * 让 CSS 入场动画重新播放；同一路由内的 query / hash 变化不重播。
 *
 * 只负责淡入，不改布局：外层仍是布局里的 .app-content 容器。
 */
export default function RouteTransition({ children }) {
  const pathname = usePathname();
  return (
    <div key={pathname} className="app-content animate-fade-in">
      {children}
    </div>
  );
}
