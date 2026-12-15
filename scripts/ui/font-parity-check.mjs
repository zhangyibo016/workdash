/**
 * 字体自托管一致性检查。
 *
 * 对比两种加载方式下聊天内容的渲染：
 *   A. 线上 Google Fonts（改造前）
 *   B. 阻断 Google Fonts + 本地 /fonts（改造后）
 *
 * 要求逐像素一致，证明自托管没有改变文字渲染。
 *
 * 用法：node scripts/ui/font-parity-check.mjs
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');
const BASE = process.env.WORKDASH_URL || 'http://127.0.0.1:3003';
const OUT = '/tmp/opencode/font-parity';
const FONT_DIR = path.join(REPO, 'public/fonts');
const FONTS_CSS = path.join(REPO, 'app/fonts.css');

const FIXTURE = `
<div class="markdown-prose" id="font-parity">
  <h1>Modern Web Guidance 字体一致性 0123</h1>
  <p>Latin text with ligatures: office, affine, flow → 1234567890.</p>
  <p>中文混排：工作台 现代 Web 字体渲染 <code>const value = 42;</code></p>
  <pre class="md-code-body"><code>def render(x):
    return f"value={x}"</code></pre>
</div>
`;

async function capture({ blockGoogle, localFonts }) {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 900, height: 700 },
    deviceScaleFactor: 1,
  });

  if (blockGoogle) {
    await context.route('https://fonts.googleapis.com/**', (route) =>
      route.abort(),
    );
    await context.route('https://fonts.gstatic.com/**', (route) =>
      route.abort(),
    );
  }

  await context.route('**/fonts/*.woff2', async (route) => {
    const name = path.basename(new URL(route.request().url()).pathname);
    try {
      const body = await readFile(path.join(FONT_DIR, name));
      await route.fulfill({
        status: 200,
        contentType: 'font/woff2',
        body,
      });
    } catch {
      await route.abort();
    }
  });

  const page = await context.newPage();
  await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.app-shell[data-route="chat"]');
  if (localFonts) {
    await page.addStyleTag({ content: await readFile(FONTS_CSS, 'utf8') });
  }
  await page.evaluate((html) => {
    const host = document.createElement('div');
    host.id = 'font-parity-host';
    host.style.cssText =
      'position:fixed;left:0;top:0;width:760px;padding:24px;background:var(--background);z-index:2147483000';
    host.innerHTML = html;
    document.querySelector('.app-shell[data-route="chat"]').appendChild(host);
  }, FIXTURE);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  const shot = await page.locator('#font-parity-host').screenshot();
  const fonts = await page.evaluate(() => ({
    geist: document.fonts.check('400 16px Geist'),
    geistMono: document.fonts.check('400 16px "Geist Mono"'),
    loaded: [...document.fonts]
      .filter((face) => face.status === 'loaded')
      .map((face) => `${face.family} ${face.weight}`),
  }));
  await browser.close();
  return { shot, fonts };
}

const { mkdir, writeFile } = await import('node:fs/promises');
await mkdir(OUT, { recursive: true });

const before = await capture({ blockGoogle: false, localFonts: false });
const after = await capture({ blockGoogle: true, localFonts: true });

await writeFile(path.join(OUT, 'google.png'), before.shot);
await writeFile(path.join(OUT, 'local.png'), after.shot);

const [a, b] = await Promise.all([
  sharp(before.shot).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
  sharp(after.shot).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
]);

let diff = 0;
if (a.info.width === b.info.width && a.info.height === b.info.height) {
  for (let i = 0; i < a.data.length; i += 1) {
    if (a.data[i] !== b.data[i]) diff += 1;
  }
}

const report = {
  base: BASE,
  size: `${a.info.width}x${a.info.height} vs ${b.info.width}x${b.info.height}`,
  diffSamples: diff,
  beforeFonts: before.fonts,
  afterFonts: after.fonts,
  out: OUT,
};
console.log(JSON.stringify(report, null, 2));

const ok =
  diff === 0 &&
  a.info.width === b.info.width &&
  a.info.height === b.info.height;
console.log(ok ? '\nOK: 字体自托管前后逐像素一致' : '\nFAIL: 字体渲染有差异');
process.exit(ok ? 0 : 1);
