#!/usr/bin/env node
/** v3: verify the long conversation truly opens (via 'show earlier' button),
 * then stream a ~long reply inside it and measure render cost. */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1';
const LONG = '20261130_181001_36ad46';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/opencode/perf-v3.json';
const R = { at: new Date().toISOString() };

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Performance.enable');
page.on('pageerror', (e) => (R.pageErrors ||= []).push(String(e).slice(0, 150)));

const metrics = async () => {
  const { metrics: m } = await cdp.send('Performance.getMetrics');
  const p = (n) => m.find((x) => x.name === n)?.value ?? 0;
  return { Script: p('ScriptDuration'), Layout: p('LayoutDuration'), RecalcStyle: p('RecalcStyleDuration'), Task: p('TaskDuration'), Heap: p('JSHeapUsedSize') };
};
const docState = () => page.evaluate(() => {
  const earlierBtn = [...document.querySelectorAll('button')].find((b) => /显示更早/.test(b.textContent || ''));
  // transcript messages: role bubbles are div.group NOT inside the sessions list
  const msgs = [...document.querySelectorAll('div.group')].filter((d) => !d.closest('li'));
  return {
    earlier: earlierBtn ? earlierBtn.textContent.trim() : null,
    msgWrappers: msgs.length,
    transcriptSample: (msgs[msgs.length - 1]?.textContent || '').slice(0, 120),
    bodyLen: document.body.innerText.length,
  };
});

const t0 = Date.now();
await page.goto(`${BASE}/chat?session=${LONG}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(20000);
R.openLong = { wallMs: Date.now() - t0, state: await docState() };
R.openLong.idle10 = (async () => { const a = await metrics(); await page.waitForTimeout(10000); const b = await metrics(); return { script: +(b.Script - a.Script).toFixed(2), task: +(b.Task - a.Task).toFixed(2), heapMB: +(b.Heap / 1048576).toFixed(1) }; })();

// ---------- streaming a longer reply inside the long session ----------
R.stream = {};
const ta = await page.$('textarea');
if (ta) {
  await page.evaluate(() => { window.__lt = []; if (!window.__ltObs) window.__ltObs = new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ t: Math.round(e.startTime), d: Math.round(e.duration) }); }); window.__ltObs.observe({ entryTypes: ['longtask'] }); return null; });
  const before = await metrics();
  const ts = Date.now();
  await ta.fill('Count from 1 to 120, one number per line, nothing else.');
  await page.keyboard.press('Enter');
  // wait for streaming to finish (text stable 5s)
  let last = '', since = 0, streaming = false, firstToken = -1;
  while (Date.now() - ts < 120000) {
    const st = await docState();
    if (firstToken < 0 && st.msgWrappers > R.openLong.state.msgWrappers) firstToken = Date.now() - ts;
    const cur = st.transcriptSample + st.msgWrappers;
    if (cur !== last) { streaming = true; since = 0; } else { since += 700; if (streaming && since >= 5000) break; }
    last = cur;
    await page.waitForTimeout(700);
  }
  const after = await metrics();
  const streamMs = Date.now() - ts;
  R.stream = {
    firstTokenMs: firstToken,
    totalMs: streamMs,
    scriptSec: +(after.Script - before.Script).toFixed(2),
    taskSec: +(after.Task - before.Task).toFixed(2),
    layoutSec: +(after.Layout - before.Layout).toFixed(2),
    recalcSec: +(after.RecalcStyle - before.RecalcStyle).toFixed(2),
    scriptPct: +(((after.Script - before.Script) / (streamMs / 1000)) * 100).toFixed(1),
    heapMB: +(after.Heap / 1048576).toFixed(1),
    longtasks: await page.evaluate(() => window.__lt),
    finalState: await docState(),
  };
  // idle after stream
  const a = await metrics(); await page.waitForTimeout(10000); const b = await metrics();
  R.stream.idleAfter = { script: +(b.Script - a.Script).toFixed(3), heapMB: +(b.Heap / 1048576).toFixed(1) };
} else R.stream = { error: 'textarea missing' };

writeFileSync(OUT, JSON.stringify(R, null, 2));
console.log(JSON.stringify(R, null, 1).slice(0, 3000));
await browser.close();
