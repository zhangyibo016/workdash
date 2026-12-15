'use client';

import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'wd-v3-theme';

/**
 * v3 配色（深空 / 日式浅色）的轻量订阅源。
 *
 * 唯一真值是 <html data-v3theme="light|dark">；缺省即日式浅色。
 */
function applyTheme(theme) {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.v3theme = theme === 'dark' ? 'dark' : 'light';
}

function getSnapshot() {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.dataset.v3theme === 'dark' ? 'dark' : 'light';
}

function getServerSnapshot() {
  return 'light';
}

function subscribe(callback) {
  if (typeof window === 'undefined') return () => {};
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-v3theme'],
  });
  const onStorage = (event) => {
    if (event.key !== STORAGE_KEY) return;
    applyTheme(event.newValue === 'dark' ? 'dark' : 'light');
    callback();
  };
  window.addEventListener('storage', onStorage);
  /* 订阅后立刻重读 DOM，纠正与 SSR 快照不一致的配色状态。 */
  const sync = setTimeout(callback, 0);
  return () => {
    clearTimeout(sync);
    observer.disconnect();
    window.removeEventListener('storage', onStorage);
  };
}

export function setV3Theme(theme) {
  applyTheme(theme);
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    /* 存不下就只影响当前会话 */
  }
}

export function useV3Theme() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
