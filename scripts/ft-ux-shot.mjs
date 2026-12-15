// 一次性验收脚本：降门槛+可视化改版截图（新建向导/任务详情流程图/语料直方图/模型仓）。
// 用法: node scripts/ft-ux-shot.mjs [outDir]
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
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 950 } })).newPage();

  await page.goto('http://127.0.0.1:3003/fine-tune', { waitUntil: 'load', timeout: 60000 });
  await page.waitForSelector('text=微调训练场', { timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.locator('text=Not now').click().catch(() => {});

  // ① 新建向导（点开高级设置）
  await page.locator('button:has-text("新建训练任务")').first().click();
  await page.waitForSelector('text=速度档', { timeout: 15000 }).catch(() => {});
  await page.locator('text=高级设置').first().click().catch(() => {});
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/ft-create.png` });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // ② 任务详情（流程图）——点 #4 行
  await page.locator('text=学校放假通知').first().click();
  await page.waitForSelector('text=阶段日志', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${OUT}/ft-detail2.png` });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // ③ 语料 tab（直方图）
  await page.locator('nav button', { hasText: '语料' }).first().click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/ft-docs.png` });

  // ④ 模型仓 tab（胜率环+对比条）
  await page.locator('nav button', { hasText: '模型仓' }).first().click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/ft-models2.png` });

  await browser.close();
  console.log('OK 4 shots →', OUT);
})().catch((e) => { console.error(e); process.exit(1); });
