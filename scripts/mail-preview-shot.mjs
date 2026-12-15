// 一次性验收脚本：/mail 面板打开线程 + PDF 附件预览的端到端截图。
// 用法: node scripts/mail-preview-shot.mjs   （依赖 playwright-core + ms-playwright 缓存）
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require(`${process.cwd()}/node_modules/.pnpm/playwright-core@1.64.0/node_modules/playwright-core`);

(async () => {
  const browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_BIN ||
      `${process.env.HOME}/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome`,
    args: ['--no-sandbox'],
  });
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();

  await page.goto('http://127.0.0.1:3003/mail', { waitUntil: 'load', timeout: 60000 });
  await page.waitForSelector('text=云谷文件扫描', { timeout: 30000 });
  await page.screenshot({ path: '/tmp/opencode/mail-list.png' });

  // 点第一个线程
  await page.click('aside button:has-text("云谷文件扫描")');
  await page.waitForSelector('article', { timeout: 20000 });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: '/tmp/opencode/mail-thread.png' });

  // 点 PDF 附件（可预览的 chip）
  const chip = page.locator('article a[title^="预览"]').first();
  await chip.waitFor({ timeout: 15000 });
  await chip.click();
  await page.waitForSelector('iframe[title$=".pdf"]', { timeout: 15000 });
  await page.waitForTimeout(2500); // 给 PDF 查看器渲染时间
  await page.screenshot({ path: '/tmp/opencode/mail-pdf-preview.png' });

  console.log('SHOTS_OK');
  await browser.close();
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
