/**
 * lib/hermes/chatLayoutBus.js — 轻量事件总线
 *
 * Header 里的 ChatPanelToggles 和 ChatWorkspace 都需要知道 sessions/workspace
 * 面板开关状态。与其用 context 把整个布局变成 client component，不如用一个
 * 简单的发布-订阅模块：ChatWorkspace 每次状态变化时发布，Header 订阅更新。
 *
 * 不依赖 React、不创建额外 context provider，两个组件各自 `'use client'`。
 */

const listeners = new Set();
let _state = null;

/** 获取最后一次发布的状态（用于 Header 组件首次渲染） */
export function getChatLayoutState() {
  return _state;
}

/** ChatWorkspace 状态变化时调用 */
export function setChatLayoutState(state) {
  _state = state;
  listeners.forEach((fn) => fn(state));
}

/** Header 组件用来订阅变化，返回取消订阅函数 */
export function onChatLayoutChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}