// 一次性验收脚本：UI 完全重写改版截图（工作台/任务详情四步叙事/我的模型/新建向导）。
// 用法: node scripts/ft-redesign-shot.mjs [outDir]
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
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(`console: ${m.text().slice(0, 160)}`); });

  await page.goto('http://127.0.0.1:3003/fine-tune', { waitUntil: 'load', timeout: 60000 });
  await page.waitForSelector('text=微调训练场', { timeout: 30000 });
  await page.waitForTimeout(2000);
  await page.locator('text=Not now').click().catch(() => {});

  // ① 工作台
  await page.screenshot({ path: `${OUT}/re-home.png` });

  // ② 任务详情（四阶段时间线）——点开「学校放假通知」，展开①语料采集与③训练
  await page.locator('text=学校放假通知').first().click();
  await page.waitForSelector('text=任务 #', { timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.locator('button:has-text("① 语料采集")').click().catch(() => {});
  await page.waitForTimeout(1800);
  await page.screenshot({ path: `${OUT}/re-detail-collect.png` });
  await page.locator('button:has-text("③ LoRA 训练")').click().catch(() => {});
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/re-detail-learn.png` });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // ③ 模型仓库
  await page.getByRole('button', { name: /模型仓库/ }).first().click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/re-models.png` });

  // ④ 新建任务向导（点开高级参数）
  await page.locator('button:has-text("新建训练任务")').first().click();
  await page.waitForSelector('text=场景模板', { timeout: 15000 }).catch(() => {});
  await page.locator('button:has-text("高级参数")').click().catch(() => {});
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/re-create.png` });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // ⑤ 专业模式控制台
  await page.locator('button:has-text("专业模式")').first().click();
  await page.waitForTimeout(600);
  await page.locator('button:has-text("专业控制台")').first().click();
  await page.waitForSelector('text=任务矩阵', { timeout: 15000 });
  await page.waitForTimeout(2000);
  await page.locator('table tbody tr').first().click().catch(() => {});
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${OUT}/re-pro-tasks.png`, fullPage: false });
  await page.locator('button:has-text("语料抓取明细")').click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/re-pro-docs.png` });
  await page.locator('button:has-text("训练采样与报警")').click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/re-pro-train.png` });
  await page.locator('button:has-text("系统")').first().click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/re-pro-sys.png` });
  await page.keyboard.press('Escape');

  console.log(errs.length ? `JS ERRORS:\n${errs.join('\n')}` : 'no page errors');
  await browser.close();
})();
