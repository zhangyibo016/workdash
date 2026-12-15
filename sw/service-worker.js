import { defaultCache } from '@serwist/next/worker';
import {
  Serwist,
  NetworkFirst,
  NetworkOnly,
  StaleWhileRevalidate,
  CacheFirst,
  ExpirationPlugin,
  CacheableResponsePlugin,
} from 'serwist';

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: [
    {
      // Must come before defaultCache so Hermes is never intercepted/cached.
      // Query strings must be allowed: `/hermes?x=1` previously fell through
      // to defaultCache's RSC/HTML caches because `(\/.*)?$` cannot match `?`.
      matcher: /\/hermes(?:\/.*)?(?:[?#].*)?$/i,
      handler: new NetworkOnly(),
    },
    {
      // The workbench root must never be replayed from a stale page cache:
      // an old HTML document points at deleted chunk hashes (white page) and
      // can restore an old UI long after a deployment. NetworkOnly keeps the
      // root as fresh as /chat below.
      matcher: ({ url }) => url.pathname === '/',
      handler: new NetworkOnly(),
    },
    {
      // Native chat page + bootstrap token must always be fresh. The trailing
      // `[?#]` branch is essential: `/chat?chatMode=dingtalk` did not match the
      // old regex, so its RSC payload got cached and a mode switch replayed the
      // stale page (the Hermes tab appeared unresponsive).
      matcher: /\/chat(?:\/.*)?(?:[?#].*)?$/i,
      handler: new NetworkOnly(),
    },
    {
      // 附件代理是二进制，且同一个 URL 会因为上游不同而返回完全不同的字节
      // （预览是转好的 PDF，下载是原件）。缓存 30 天意味着一次错误的回退会被
      // 一直重放：服务端修好了，用户点下载拿到的还是那份打不开的旧文件。
      matcher: /\/api\/yungu\/(?:attachment|image)(?:\/.*)?(?:[?#].*)?$/i,
      handler: new NetworkOnly(),
    },
    {
      matcher: /\/api\/hermes(?:\/.*)?(?:[?#].*)?$/i,
      handler: new NetworkOnly(),
    },
    {
      // Application data owned by the client-side LocalStore (IndexedDB).
      // Excluded from generic response caching to avoid double-cache
      // consistency bugs (stale SW responses overwriting fresher renders).
      matcher: /\/api\/(?:dingtalk|knowledge)(?:\/.*)?(?:[?#].*)?$/i,
      handler: new NetworkOnly(),
    },
    {
      // ChatGPT remote desktop (Selkies) must bypass the SW entirely: its
      // document is loaded inside an iframe where any SW interception or
      // stale cache hit breaks the load (WebSockets bypass fetch events, but
      // the document/assets/api calls do not). Keep it a pure passthrough.
      matcher: /\/chatgpt-desktop(?:\/.*)?(?:[?#].*)?$/i,
      handler: new NetworkOnly(),
    },
    {
      // The embedded browser is per-tab and per-session, and its documents are
      // the output of a live proxy. A cached copy can outlive a deployment (old
      // HTML → 404 chunks → white page) or replay another request's error page,
      // so it is always network-only. `/api/browser` is matched explicitly too:
      // it is caught by `\/browser` but keeping both makes the intent obvious.
      matcher: /\/api\/browser(?:\/.*)?(?:[?#].*)?$/i,
      handler: new NetworkOnly(),
    },
    {
      matcher: /\/browser(?:\/.*)?(?:[?#].*)?$/i,
      handler: new NetworkOnly(),
    },
    ...defaultCache,
    {
      matcher: /\/api\/.*/i,
      method: 'GET',
      handler: new NetworkFirst({
        cacheName: 'api-cache',
        networkTimeoutSeconds: 10,
        plugins: [
          new CacheableResponsePlugin({ statuses: [0, 200] }),
          new ExpirationPlugin({
            maxEntries: 100,
            maxAgeSeconds: 60 * 60 * 24 * 30,
          }),
        ],
      }),
    },
    {
      matcher: /\/(projects|kanban|calendar|meetings|files|settings|hermes-frame)(?:\/|$)/i,
      handler: new StaleWhileRevalidate({
        cacheName: 'pages-cache',
        plugins: [
          new CacheableResponsePlugin({ statuses: [0, 200] }),
          new ExpirationPlugin({
            maxEntries: 50,
            maxAgeSeconds: 60 * 60 * 24 * 30,
          }),
        ],
      }),
    },
    {
      matcher: /\.(?:png|jpg|jpeg|svg|gif|webp|ico)$/i,
      handler: new CacheFirst({
        cacheName: 'images-cache',
        plugins: [
          new ExpirationPlugin({
            maxEntries: 100,
            maxAgeSeconds: 60 * 60 * 24 * 7,
          }),
        ],
      }),
    },
  ],
});

self.addEventListener('push', (event) => {
  let data = { title: 'WorkDash', body: 'You have a notification' };
  if (event.data) {
    try {
      data = event.data.json();
    } catch {
      data.body = event.data.text();
    }
  }

  const options = {
    body: data.body,
    icon: '/icons/icon-192x192.png',
    badge: '/icons/icon-192x192.png',
    vibrate: [100, 50, 100],
    data: data.url || '/',
    tag: data.tag || undefined,
    renotify: Boolean(data.tag),
    actions: data.actions || [],
  };

  event.waitUntil(
    (async () => {
      // 用户就在 WorkDash 前台时不必打断（Hermes 完成通知带这个标记）。
      // 后台标签页 visibilityState=hidden，仍然会弹。
      if (data.silentIfVisible) {
        const windows = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        const visible = windows.some(
          (client) => client.visibilityState === 'visible',
        );
        if (visible) return;
      }
      await self.registration.showNotification(data.title, options);
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data || '/';
  event.waitUntil(
    (async () => {
      const absolute = new URL(target, self.location.origin).href;
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      const sameOrigin = windows.filter((client) =>
        client.url.startsWith(self.location.origin),
      );
      if (sameOrigin.length) {
        const client = sameOrigin[0];
        await client.focus();
        if ('navigate' in client) {
          try {
            await client.navigate(absolute);
            return;
          } catch {
            // 某些浏览器不允许 SW 导航已有窗口，退回新窗口。
          }
        }
      }
      await self.clients.openWindow(absolute);
    })(),
  );
});

serwist.addEventListeners();
