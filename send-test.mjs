import { chromium } from '@playwright/test';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + String(e).slice(0, 300)));

await page.goto('http://127.0.0.1:3003/chat', { waitUntil: 'networkidle', timeout: 60000 });
await page.waitForTimeout(8000); // 等 websocket 连接

// 发一条测试消息
const ta = await page.$('textarea');
if (!ta) { console.log('NO TEXTAREA'); process.exit(1); }
await ta.fill('ping');
await page.keyboard.press('Enter');
await page.waitForTimeout(15000); // 等 AI 回复流式输出

const state = await page.evaluate(() => {
  const bubbles = [...document.querySelectorAll('.message-in')];
  return {
    bubbleCount: bubbles.length,
    bubbles: bubbles.slice(-4).map((b) => ({
      cls: b.className.slice(0, 80),
      opacity: getComputedStyle(b).opacity,
      text: (b.textContent || '').slice(0, 60),
      animationName: getComputedStyle(b).animationName,
      animationPlayState: getComputedStyle(b).animationPlayState,
      animationDelay: getComputedStyle(b).animationDelay,
    })),
    bodyText: document.body.innerText.slice(-300),
  };
});
console.log(JSON.stringify(state, null, 2));
console.log('CONSOLE ERRORS:', errors.length ? errors.slice(0, 6) : 'none');
await page.screenshot({ path: '/tmp/opencode/shot3-send.png' });
await browser.close();
