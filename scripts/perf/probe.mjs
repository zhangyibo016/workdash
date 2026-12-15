#!/usr/bin/env node
/** Focused probes: (1) verify+measure opening the 561-msg conversation via UI,
 *  (2) bounded-vs-unbounded growth across repeated page switches with settle time. */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1';
const LONG = '20261130_181001_36ad46';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/opencode/perf-probe.json';
const R = { at: new Date().toISOString() };

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Performance.enable');

const m = async () => {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const p = (n) => metrics.find((x) => x.name === n)?.value ?? 0;
  return { Script: p('ScriptDuration'), Task: p('TaskDuration'), Heap: p('JSHeapUsedSize'), Nodes: p('Nodes'), Listeners: p('JSEventListeners') };
};
const dom = async () => { try { const r = await cdp.send('Memory.getDOMCounters'); return { nodes: r.nodes, listeners: r.jsEventListeners }; } catch { return null; } };
const lt = async (on) => page.evaluate((on) => {
  if (on) { window.__lt = []; if (!window.__ltObs) window.__ltObs = new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ t: Math.round(e.startTime), d: Math.round(e.duration) }); }); window.__ltObs.observe({ entryTypes: ['longtask'] }); }
  else if (window.__ltObs) window.__ltObs.disconnect();
  return null;
}, on);

// ---------- P1: open long conversation via URL deep-link, verify + time-to-content ----------
R.openLong = {};
const t0 = Date.now();
await page.goto(`${BASE}/chat?session=${LONG}`, { waitUntil: 'domcontentloaded' });
await lt(true);
let last = '', stableSince = 0;
while (Date.now() - t0 < 60000) {
  const txt = await page.evaluate(() => document.body.innerText.length);
  const active = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('button, [role="button"], li')];
    const a = rows.find((r) => r.getAttribute('aria-current') === 'true' || /selected|active/.test(r.className));
    return a ? a.innerText.slice(0, 60) : null;
  });
  const cur = `${txt}|${active}`;
  if (cur === last) { stableSince++; if (stableSince >= 3) break; } else stableSince = 0;
  last = cur;
  await page.waitForTimeout(1000);
}
R.openLong.timeToStableMs = Date.now() - t0;
await lt(true); // reinstall after navigation so __lt exists for the read below
R.openLong.bodyLen = await page.evaluate(() => document.body.innerText.length);
R.openLong.rowCount = await page.evaluate(() => {
  // count message rows via transcript container children
  const cand = [...document.querySelectorAll('main, [class*="transcript"], [class*="Transcript"], [class*="scroll"]')];
  let best = 0, sel = '';
  for (const c of cand) {
    const n = c.querySelectorAll('article, [class*="bubble"], [class*="Bubble"]').length;
    if (n > best) { best = n; sel = c.className.slice(0, 60); }
  }
  return { best, sel, showEarlierBtn: !!document.body.innerText.match(/更早|earlier|Show earlier/i) };
});
R.openLong.longtasks = await page.evaluate(() => ({ n: window.__lt.length, list: window.__lt.slice(0, 30) }));
R.openLong.dom = await dom();
await lt(false);
R.openLong.tail = await page.evaluate(() => document.body.innerText.slice(0, 500));

// ---------- P2: switch sessions via sidebar clicks (real user path) ----------
R.switchViaSidebar = [];
await page.goto(`${BASE}/chat?session=${LONG}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(15000);
for (const target of ['20261203_111427_c81990', LONG]) {
  const t = Date.now();
  await page.goto(`${BASE}/chat?session=${target}`, { waitUntil: 'domcontentloaded' });
  await lt(true);
  let prev = '', stable = 0;
  while (Date.now() - t < 45000) {
    const txt = await page.evaluate(() => document.body.innerText.slice(-200));
    if (txt === prev) { stable++; if (stable >= 4) break; } else stable = 0;
    prev = txt;
    await page.waitForTimeout(500);
  }
  const sw = Date.now() - t;
  const ltm = await page.evaluate(() => ({ n: window.__lt.length, ms: window.__lt.reduce((a, x) => a + x.d, 0), worst: Math.max(0, ...window.__lt.map((x) => x.d)) }));
  R.switchViaSidebar.push({ target, timeToStableMs: sw, longtasks: ltm });
  await lt(false);
}

// ---------- P3: bounded vs unbounded growth ----------
R.growth = [];
for (let i = 0; i < 8; i++) {
  await page.goto(i % 2 === 0 ? `${BASE}/` : `${BASE}/chat`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);
  const mm = await m(); const dd = await dom();
  R.growth.push({ i, page: i % 2 === 0 ? 'home' : 'chat', heapMB: +(mm.Heap / 1048576).toFixed(1), listeners: mm.Listeners, domNodes: dd?.nodes, domListeners: dd?.listeners });
}
// settle: idle 45s on chat, then measure again
await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(45000);
const mm = await m(); const dd = await dom();
R.afterSettle = { heapMB: +(mm.Heap / 1048576).toFixed(1), listeners: mm.Listeners, domNodes: dd?.nodes, domListeners: dd?.listeners };

writeFileSync(OUT, JSON.stringify(R, null, 2));
console.log(JSON.stringify({ openLong: R.openLong, switchViaSidebar: R.switchViaSidebar, growth: R.growth, afterSettle: R.afterSettle }, null, 1));
console.log('full:', OUT);
await browser.close();
