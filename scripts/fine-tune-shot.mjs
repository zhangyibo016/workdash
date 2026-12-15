// 一次性验收脚本：/fine-tune 微调训练场面板截图（任务列表/详情/模型仓）。
// 用法: node scripts/fine-tune-shot.mjs [outDir]   （依赖 playwright-core + ms-playwright 缓存，同 mail-preview-shot.mjs）
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { chromium } = require(`${process.cwd()}/node_modules/.pnpm/playwright-core@1.64.0/node_modules/playwright-core`);

const OUT = process.argv[2] || '/tmp/workdash/ft/shots';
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
  await page.waitForTimeout(1500); // 等 SWR 首屏数据
  await page.screenshot({ path: `${OUT}/ft-tasks.png` });

  // 点开 task 2（幼儿园家校沟通）详情（模态）
  const row = page.locator('text=幼儿园家校沟通').first();
  if (await row.count()) {
    await row.click();
    await page.waitForSelector('text=任务详情', { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/ft-task-detail.png` });
    await page.keyboard.press('Escape'); // 关模态，否则遮罩挡住 tab 点击
    await page.waitForTimeout(600);
  }

  // 模型仓 tab
  const modelsTab = page.locator('button:has-text("模型仓")').first();
  if (await modelsTab.count()) {
    await modelsTab.click();
    await page.waitForTimeout(1800);
    await page.screenshot({ path: `${OUT}/ft-models.png` });
  }

  await browser.close();
  console.log('shots ->', OUT);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
