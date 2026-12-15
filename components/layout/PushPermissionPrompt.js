'use client';

import { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/Toast';

/**
 * 浏览器通知订阅入口。
 *
 * 只在「真的能用」的时候出现，避免在 http:// 入口或未配置 VAPID 时反复骚扰：
 *   1. 安全上下文（HTTPS 或 localhost）——浏览器 Web Push 的硬性要求
 *   2. 服务端已配置 VAPID（从 /api/push/status 运行时读取，不依赖构建期内联）
 *   3. 用户没有「稍后」或「不再提示」
 *
 * 两种展示状态：
 *   - prompt    : 权限还是 default，需要用户点「允许」触发原生授权
 *   - subscribe : 权限已给但还没有 push 订阅（常见于 Safari：它要求
 *                 pushManager.subscribe() 必须由用户手势触发，页面加载时
 *                 静默订阅会被拒绝），点「开启通知」补订阅
 */

const SNOOZE_KEY = 'wd:push:snoozeUntil';
const DISMISS_KEY = 'wd:push:dismissed';
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

function base64UrlToUint8Array(value) {
  const padding = '='.repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

async function fetchPushStatus() {
  const response = await fetch('/api/push/status', { cache: 'no-store' });
  if (!response.ok) throw new Error(`status ${response.status}`);
  return response.json();
}

async function subscribeWithKey(publicKey) {
  const registration = await navigator.serviceWorker.ready;
  const existing = await registration.pushManager.getSubscription();
  if (existing) return existing;

  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: base64UrlToUint8Array(publicKey),
  });

  const response = await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(subscription),
  });
  if (!response.ok) {
    throw new Error(`保存订阅失败 (${response.status})`);
  }
  return subscription;
}

function describeSubscribeError(error) {
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return '当前是 http:// 入口，浏览器不允许推送。需要通过 HTTPS（或 localhost）访问。';
  }
  if (error?.name === 'NotAllowedError') {
    return '浏览器拒绝了订阅。请在站点设置里允许通知，或点「开启通知」再试一次。';
  }
  if (error?.name === 'InvalidStateError') {
    return '订阅状态异常，请刷新页面后重试。';
  }
  return error?.message || '未知错误';
}

export default function PushPermissionPrompt() {
  // null | 'prompt' | 'subscribe'
  const [mode, setMode] = useState(null);
  const { success, error: toastError } = useToast();

  useEffect(() => {
    let cancelled = false;
    let timer;

    (async () => {
      if (
        typeof window === 'undefined' ||
        !('Notification' in window) ||
        !('serviceWorker' in navigator) ||
        !('PushManager' in window)
      ) {
        return;
      }
      // http:// 入口（非 localhost）根本不可能订阅，直接不展示。
      if (!window.isSecureContext) return;
      if (window.localStorage.getItem(DISMISS_KEY) === '1') return;

      const snoozeUntil = Number(window.localStorage.getItem(SNOOZE_KEY) || 0);
      if (snoozeUntil > Date.now()) return;

      let status;
      try {
        status = await fetchPushStatus();
      } catch {
        return;
      }
      if (cancelled || !status?.configured || !status.publicKey) return;

      // 已有订阅：什么都不用做。
      try {
        const registration = await navigator.serviceWorker.ready;
        if (await registration.pushManager.getSubscription()) return;
      } catch {
        return;
      }

      if (Notification.permission === 'granted') {
        // Safari 会拒绝非手势触发的订阅，先静默试一次，失败就请用户点一下。
        try {
          await subscribeWithKey(status.publicKey);
          return;
        } catch (err) {
          console.warn('[push] 静默补订阅失败:', err?.message || err);
          if (!cancelled) setMode('subscribe');
          return;
        }
      }

      if (Notification.permission !== 'default') return;

      if (cancelled) return;
      timer = setTimeout(() => setMode('prompt'), 2000);
    })();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const subscribe = async () => {
    setMode(null);
    try {
      const status = await fetchPushStatus();
      if (!status?.configured || !status.publicKey) {
        toastError({
          title: '通知尚未配置',
          description: '服务端缺少 VAPID 密钥，暂时无法订阅。',
        });
        return;
      }
      await subscribeWithKey(status.publicKey);
      success({
        title: '通知已开启',
        description: '任务与承诺到期时会提醒你。',
      });
    } catch (err) {
      toastError({
        title: '订阅通知失败',
        description: describeSubscribeError(err),
      });
      // 留在「补订阅」状态，方便用户再点一次（Safari 需要手势）。
      setMode('subscribe');
    }
  };

  const handleAllow = async () => {
    setMode(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        if (permission === 'denied') {
          toastError({
            title: '通知已被浏览器拦截',
            description: '请在浏览器的站点设置里允许通知后再试。',
          });
        }
        return;
      }
      await subscribe();
    } catch (err) {
      toastError({
        title: '订阅通知失败',
        description: describeSubscribeError(err),
      });
    }
  };

  const handleSnooze = () => {
    window.localStorage.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS));
    setMode(null);
  };

  const handleNever = () => {
    window.localStorage.setItem(DISMISS_KEY, '1');
    setMode(null);
  };

  if (!mode) return null;

  const needsPermission = mode === 'prompt';

  return (
    <div className="material-float fixed bottom-4 right-4 z-[100] w-[min(22rem,calc(100vw-2rem))] rounded-2xl border border-black/[0.08] p-4">
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--surface-container-high)]">
          <Bell size={20} className="text-[var(--accent)]" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-[var(--text-primary)]">
            {needsPermission ? '开启浏览器通知' : '完成通知订阅'}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
            {needsPermission
              ? '任务到期、承诺到期时提醒你。也可以稍后再说。'
              : '浏览器已允许通知，再点一下完成订阅（Safari 需要这一步）。'}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              onClick={needsPermission ? handleAllow : subscribe}
            >
              {needsPermission ? '允许' : '开启通知'}
            </Button>
            <Button size="sm" variant="ghost" onClick={handleSnooze}>
              7 天内不再提示
            </Button>
            <Button size="sm" variant="ghost" onClick={handleNever}>
              不再提示
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}