#!/usr/bin/env node
/** Attribute streaming long tasks: profile the send+stream window, correlate
 * longtask timestamps with profile samples. */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/opencode/perf-streamprof.json';
const R = {};

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Performance.enable');
await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(10000);

await page.evaluate(() => {
  window.__lt = [];
  if (!window.__ltObs) window.__ltObs = new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ t: Math.round(e.startTime), d: Math.round(e.duration) }); });
  window.__ltObs.observe({ entryTypes: ['longtask'] });
  return null;
});

await cdp.send('Profiler.enable');
await cdp.send('Profiler.setSamplingInterval', { interval: 5 });
await cdp.send('Profiler.start');

const ta = await page.$('textarea');
await ta.fill('Count from 1 to 120, one number per line, nothing else.');
const tSend = Date.now();
await page.keyboard.press('Enter');

// wait until stream settles (text stable 6s)
let last = '', since = 0;
while (Date.now() - tSend < 120000) {
  const cur = await page.evaluate(() => document.body.innerText.slice(-400));
  if (cur === last) { since += 700; if (since >= 6000 && Date.now() - tSend > 8000) break; } else since = 0;
  last = cur;
  await page.waitForTimeout(700);
}
const { profile } = await cdp.send('Profiler.stop');
R.longtasks = await page.evaluate(() => window.__lt);
R.streamWallMs = Date.now() - tSend;

// bucket samples into 250ms windows, find windows overlapping longtasks
const nodes = new Map(profile.nodes.map((n) => [n.id, n.callFrame]));
const win = new Map(); // windowStart -> count per fn
let t0 = null;
const timeDeltas = profile.timeDeltas || [];
let acc = 0;
const samples = profile.samples || [];
const times = [];
for (let i = 0; i < samples.length; i++) {
  acc += timeDeltas[i] || 0;
  times.push(acc);
}
for (let i = 0; i < samples.length; i++) {
  const cf = nodes.get(samples[i]);
  if (!cf) continue;
  const fn = `${cf.functionName || '(anon)'} @ ${(cf.url || '').split('/').slice(-2).join('/')}`;
  const w = Math.floor(times[i] / 250) * 250;
  if (!win.has(w)) win.set(w, new Map());
  const m = win.get(w);
  m.set(fn, (m.get(fn) || 0) + 1);
}
// longtask windows analysis
R.longtaskAttribution = R.longtasks.map((lt) => {
  const wStart = Math.floor(lt.t / 250) * 250;
  const keys = [wStart, wStart + 250, wStart - 250];
  const agg = new Map();
  for (const k of keys) {
    const m = win.get(k);
    if (!m) continue;
    for (const [fn, n] of m) agg.set(fn, (agg.get(fn) || 0) + n);
  }
  const top = [...agg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  return { longtask: lt, topFunctions: top };
});

// also overall top during the whole stream window
const totalAgg = new Map();
for (const [w, m] of win) { if (w >= 0) for (const [fn, n] of m) totalAgg.set(fn, (totalAgg.get(fn) || 0) + n); }
R.topOverall = [...totalAgg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);

writeFileSync(OUT, JSON.stringify(R, null, 2));
console.log('longtasks:', JSON.stringify(R.longtasks));
console.log('\nper-longtask attribution:');
for (const a of R.longtaskAttribution) {
  console.log(`\n  task @${a.longtask.t}ms dur=${a.longtask.d}ms`);
  for (const [fn, n] of a.topFunctions.slice(0, 6)) console.log(`    ${String(n).padStart(4)}  ${fn}`);
}
console.log('\noverall top during stream:');
for (const [fn, n] of R.topOverall.slice(0, 15)) console.log(`  ${String(n).padStart(5)}  ${fn}`);
await browser.close();
