/**
 * 原生 <dialog> 浮层回归：Dialog / Drawer 的开关、Esc、X、遮罩、
 * 滚动锁、焦点圈定与归还。
 *
 * 用法：node scripts/ui/overlay-check.mjs [--base http://127.0.0.1:3100]
 */

import { chromium } from '@playwright/test';

const args = process.argv.slice(2);
const baseIndex = args.indexOf('--base');
const BASE = baseIndex >= 0 ? args[baseIndex + 1] : 'http://127.0.0.1:3100';

const results = [];
function check(name, ok, extra) {
  results.push({ name, ok, extra });
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? `  ${extra}` : ''}`);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error)));

await page.goto(`${BASE}/ui-probe`, {
  waitUntil: 'domcontentloaded',
  timeout: 180000,
});
await page.waitForSelector('#open-dialog', { timeout: 180000 });
// 等 React 真正接管按钮，否则 hydration 完成前的点击会丢。
await page.waitForFunction(
  () => {
    const el = document.querySelector('#open-dialog');
    return el && Object.keys(el).some((key) => key.startsWith('__reactProps'));
  },
  undefined,
  { timeout: 60000 },
);

const dialog = page.locator('dialog:has(#dialog-body)');
const drawer = page.locator('dialog:has(#drawer-body)');

async function state(locator) {
  return locator.evaluate((el) => ({
    open: el.hasAttribute('open'),
    display: getComputedStyle(el).display,
  }));
}

async function waitClosed(locator) {
  await locator.waitFor({ state: 'detached', timeout: 3000 });
}

async function waitOpen(locator) {
  await locator.waitFor({ state: 'attached', timeout: 3000 });
  await page.waitForFunction(
    (el) => el.hasAttribute('open'),
    await locator.elementHandle(),
    { timeout: 3000 },
  );
}

// ---- Dialog ----
check('dialog 初始不存在', (await dialog.count()) === 0);

await page.click('#open-dialog');
await waitOpen(dialog);
await page.waitForTimeout(250);

const openState = await state(dialog);
check(
  'dialog 打开后 [open] 且可见',
  openState.open && openState.display !== 'none',
);

const topLayer = await page.evaluate(() => {
  const el = document.querySelector('dialog:has(#dialog-body)');
  return el.matches(':modal');
});
check('dialog 处于 top layer (:modal)', topLayer);

const scrollLocked = await page.evaluate(() => document.body.style.overflow);
check('dialog 打开时锁定 body 滚动', scrollLocked === 'hidden', scrollLocked);

const focusInside = await page.evaluate(() => {
  const el = document.querySelector('dialog:has(#dialog-body)');
  return el.contains(document.activeElement);
});
check('dialog 打开时焦点在浮层内', focusInside);

// Tab 循环不应跑出 dialog
const stayedInside = await page.evaluate(async () => {
  const dialogEl = document.querySelector('dialog:has(#dialog-body)');
  for (let i = 0; i < 25; i += 1) {
    const focusables = dialogEl.querySelectorAll(
      'button, input, [tabindex]:not([tabindex="-1"])',
    );
    if (!focusables.length) return false;
    focusables[(i + 1) % focusables.length].focus();
    if (!dialogEl.contains(document.activeElement)) return false;
  }
  return true;
});
check('dialog 焦点不逃逸（模拟 Tab 循环）', stayedInside);

// Esc
await page.keyboard.press('Escape');
await waitClosed(dialog);
await page.waitForTimeout(50);
const bodyAfter = await page.evaluate(() => document.body.style.overflow);
check('Esc 关闭 dialog', (await dialog.count()) === 0);
check('关闭后恢复 body 滚动', bodyAfter !== 'hidden', bodyAfter);
const restored = await page.evaluate(
  () => document.activeElement?.id || document.activeElement?.tagName,
);
check('关闭后焦点归还触发器', restored === 'open-dialog', restored);
check(
  'onClose 被调用一次',
  (await page.textContent('#dialog-closes')) === 'dialog closes: 1',
);

// X 按钮
await page.click('#open-dialog');
await waitOpen(dialog);
await page.waitForTimeout(200);
await page.click('dialog[open] button[aria-label="Close dialog"]');
await waitClosed(dialog);
check(
  'X 按钮关闭 dialog 且计数 +1',
  (await page.textContent('#dialog-closes')) === 'dialog closes: 2',
);

// 遮罩
await page.click('#open-dialog');
await waitOpen(dialog);
await page.waitForTimeout(200);
await page.click(
  'dialog[open] div.fixed.inset-0 > button[aria-hidden="true"]',
  {
    position: { x: 30, y: 30 },
  },
);
await waitClosed(dialog);
check(
  '点击遮罩关闭 dialog 且计数 +1',
  (await page.textContent('#dialog-closes')) === 'dialog closes: 3',
);

// ---- Drawer ----
check('drawer 初始不存在', (await drawer.count()) === 0);

await page.click('#open-drawer');
await waitOpen(drawer);
await page.waitForTimeout(250);
check(
  'drawer 打开后 [open] 且处于 top layer',
  await page.evaluate(() => {
    const el = document.querySelector('dialog:has(#drawer-body)');
    return el.hasAttribute('open') && el.matches(':modal');
  }),
);

await page.keyboard.press('Escape');
await waitClosed(drawer);
check(
  'Esc 关闭 drawer',
  (await page.textContent('#drawer-closes')) === 'drawer closes: 1',
);

await page.click('#open-drawer');
await waitOpen(drawer);
await page.waitForTimeout(200);
await page.click('dialog[open] button[aria-label="Close panel"]');
await waitClosed(drawer);
check(
  'X 按钮关闭 drawer',
  (await page.textContent('#drawer-closes')) === 'drawer closes: 2',
);

await page.click('#open-drawer');
await waitOpen(drawer);
await page.waitForTimeout(200);
await page.click(
  'dialog[open] div.fixed.inset-0 > button[aria-hidden="true"]',
  {
    position: { x: 30, y: 30 },
  },
);
await waitClosed(drawer);
check(
  '点击遮罩关闭 drawer',
  (await page.textContent('#drawer-closes')) === 'drawer closes: 3',
);

await page
  .screenshot({ path: '/tmp/opencode/overlay-check/final.png' })
  .catch(() => {});
check('无页面错误', pageErrors.length === 0, pageErrors.join(' | '));

await browser.close();

const failed = results.filter((item) => !item.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} 通过` +
    (failed.length ? `，失败：${failed.map((f) => f.name).join('；')}` : ''),
);
process.exit(failed.length ? 1 : 0);
