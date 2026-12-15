#!/usr/bin/env node
/** Idle CPU + heap of the dashboard pages with resident pollers. */
import { chromium } from '@playwright/test';

const BASE = 'http://127.0.0.1';
const pages = ['/', '/monitor', '/fine-tune', '/control', '/dingtalk-monitor', '/meetings', '/mail', '/kanban', '/chat'];
const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Performance.enable');
const metrics = async () => {
  const { metrics: m } = await cdp.send('Performance.getMetrics');
  const p = (n) => m.find((x) => x.name === n)?.value ?? 0;
  return { Script: p('ScriptDuration'), Task: p('TaskDuration'), RecalcStyle: p('RecalcStyleDuration'), Heap: p('JSHeapUsedSize') };
};
const out = [];
for (const path of pages) {
  try {
    await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(5000);
    const a = await metrics();
    await page.waitForTimeout(20000);
    const b = await metrics();
    const s = 20;
    out.push({
      path,
      scriptPct: +(((b.Script - a.Script) / s) * 100).toFixed(2),
      taskPct: +(((b.Task - a.Task) / s) * 100).toFixed(2),
      recalcSec: +(b.RecalcStyle - a.RecalcStyle).toFixed(2),
      heapMB: +(b.Heap / 1048576).toFixed(1),
      requestsIn20s: await page.evaluate(() => performance.getEntriesByType('resource').filter((r) => r.startTime > performance.now() - 20000).length),
    });
  } catch (e) { out.push({ path, error: String(e).slice(0, 100) }); }
}
console.log(JSON.stringify(out, null, 1));
await browser.close();
