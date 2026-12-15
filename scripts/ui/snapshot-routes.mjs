/**
 * 页面基线截图工具（UI 改造前后对照用）。
 *
 * 用法：
 *   node scripts/ui/snapshot-routes.mjs --out /tmp/ui-before
 *   node scripts/ui/snapshot-routes.mjs --out /tmp/ui-after \
 *     --routes /,/chat,/kanban --widths 1440,390 --themes light,dark
 *
 * 产物：<out>/<theme>-<width>/<route>.png + manifest.json
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from '@playwright/test';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const BASE = arg('base', process.env.WORKDASH_URL || 'http://127.0.0.1:3003');
const OUT = path.resolve(arg('out', '/tmp/opencode/ui-snapshots'));
const ROUTES = arg('routes', '/,/chat,/kanban,/control,/yungu')
  .split(',')
  .map((route) => route.trim())
  .filter(Boolean);
const WIDTHS = arg('widths', '1440,390')
  .split(',')
  .map((width) => Number.parseInt(width, 10))
  .filter(Boolean);
const THEMES = arg('themes', 'light,dark')
  .split(',')
  .map((theme) => theme.trim())
  .filter(Boolean);

const browser = await chromium.launch();
const manifest = [];

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    const context = await browser.newContext({
      viewport: { width, height: width >= 1024 ? 900 : 844 },
      deviceScaleFactor: 1,
    });
    await context.addInitScript((value) => {
      try {
        window.localStorage.setItem('wd-v3-theme', value);
      } catch {
        /* ignore */
      }
    }, theme);

    const page = await context.newPage();
    const dir = path.join(OUT, `${theme}-${width}`);
    await mkdir(dir, { recursive: true });

    // 容器里可能注册过 Service Worker，`/` 会命中旧缓存导致主题不生效。
    // 第一次进入后注销 SW、清缓存并重载，确保截图来自当前服务端。
    let cleaned = false;

    for (const route of ROUTES) {
      const name =
        route === '/' ? 'home' : route.replace(/^\//, '').replace(/\//g, '-');
      const started = Date.now();
      const errors = [];
      page.removeAllListeners('pageerror');
      page.on('pageerror', (error) => errors.push(String(error)));

      let response = await page
        .goto(`${BASE}${route}`, {
          waitUntil: 'domcontentloaded',
          timeout: 60_000,
        })
        .catch((error) => ({ status: () => `ERR ${error.message}` }));

      if (!cleaned) {
        cleaned = true;
        await page.evaluate(async () => {
          try {
            const registrations =
              await navigator.serviceWorker.getRegistrations();
            await Promise.all(
              registrations.map((registration) => registration.unregister()),
            );
            const keys = await caches.keys();
            await Promise.all(keys.map((key) => caches.delete(key)));
          } catch {
            /* ignore */
          }
        });
        errors.length = 0;
        response = await page
          .goto(`${BASE}${route}`, {
            waitUntil: 'domcontentloaded',
            timeout: 60_000,
          })
          .catch((error) => ({ status: () => `ERR ${error.message}` }));
      }

      await page.waitForTimeout(1200);
      // 有些静态页在 hydration 后会把 data-v3theme 重置回服务端快照值。
      // 主题不一致时点一次顶栏配色按钮，保证截图真的是目标主题。
      const activeTheme = await page.evaluate(
        () => document.documentElement.dataset.v3theme || 'light',
      );
      if (activeTheme !== theme) {
        const toggle = page.locator('button[aria-label^="配色"]').first();
        if (await toggle.count()) {
          await toggle.click();
          await page.waitForTimeout(400);
        }
      }
      await page.screenshot({
        path: path.join(dir, `${name}.png`),
        fullPage: false,
      });

      manifest.push({
        theme,
        width,
        route,
        status: response?.status?.() ?? null,
        elapsedMs: Date.now() - started,
        errors,
      });
      console.log(`${theme}/${width} ${route} -> ${response?.status?.()}`);
    }

    await context.close();
  }
}

await writeFile(
  path.join(OUT, 'manifest.json'),
  JSON.stringify(
    { base: BASE, checkedAt: new Date().toISOString(), manifest },
    null,
    2,
  ),
);
await browser.close();
console.log(`\nDone: ${OUT}`);
