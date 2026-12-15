// 一次性验收脚本：训练资源监视器面板截图（训练 tab → Run 详情 → 资源监视卡片）。
// 用法: node scripts/ft-monitor-shot.mjs [outDir] [taskId]   （依赖 playwright-core + ms-playwright 缓存）
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { chromium } = require(`${process.cwd()}/node_modules/.pnpm/playwright-core@1.64.0/node_modules/playwright-core`);

const OUT = process.argv[2] || '/tmp/workdash/ft/shots';
const TASK = process.argv[3] || '4';
mkdirSync(OUT, { recursive: true });

(async () => {
  const browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_BIN ||
      `${process.env.HOME}/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome`,
    args: ['--no-sandbox'],
  });
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();

  await page.goto('http://127.0.0.1:3003/fine-tune', { waitUntil: 'load', timeout: 60000 });
  await page.waitForSelector('text=微调训练场', { timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.locator('text=Not now').click().catch(() => {}); // 关浏览器通知授权气泡

  await page.locator('nav button', { hasText: '训练' }).first().click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/ft-runs.png` });

  const runBtn = page.locator(`button:has-text("（任务#${TASK}）")`).first();
  await runBtn.click();
  await page.waitForSelector('text=资源监视', { timeout: 20000 });
  await page.waitForTimeout(2500); // 等 SWR 刷新出曲线
  await page.screenshot({ path: `${OUT}/ft-monitor.png` });

  await browser.close();
  console.log('OK', `${OUT}/ft-monitor.png`);
})().catch((e) => { console.error(e); process.exit(1); });
