'use client';

import { useEffect, useState } from 'react';

/**
 * 英语学习中心（services/english-center 边车）的嵌入壳。
 *
 * 页面本体由边车渲染（作业解析 / 确认页 / 今日复习 / 学习项），这里只负责
 * 铺满可视区域。路径前缀 `/english-app` 由 next.config.mjs 的 rewrite 转给
 * `http://english-center:3030`，所以边车不需要发布端口给浏览器。
 *
 * 支持 `?view=today|items|dictation|chat` 直接打开对应子页（顶栏卡片的
 * 「今日复习」等快捷操作会带这个参数）。
 */
const VIEWS = {
  today: '/english-app/today',
  items: '/english-app/items',
  dictation: '/english-app/dictation',
  chat: '/english-app/chat',
};

export default function EnglishFrameClient() {
  const [src, setSrc] = useState('/english-app/');

  useEffect(() => {
    const view = new URLSearchParams(window.location.search).get('view');
    if (view && VIEWS[view]) setSrc(VIEWS[view]);
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--background)]">
      <iframe
        src={src}
        title="英语学习中心"
        className="block min-h-0 w-full flex-1 border-0"
        allow="microphone; clipboard-read; clipboard-write"
      />
    </div>
  );
}
