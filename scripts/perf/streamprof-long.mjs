#!/usr/bin/env node
/** Streaming long-task attribution inside the 561-msg long session.
 * Also diagnoses the intermittently-stuck disabled composer (switching state). */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/opencode/perf-streamprof-long.json';
const R = {};

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Performance.enable');
await page.goto(`${BASE}/chat?session=20261130_181001_36ad46`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(20000);

const uiState = () => page.evaluate(() => {
  const ta = document.querySelector('textarea');
  const send = [...document.querySelectorAll('button')].find((b) => /^send$/i.test(b.textContent.trim()) || /send/i.test(b.getAttribute('aria-label') || ''));
  const earlier = [...document.querySelectorAll('button')].find((b) => /显示更早/.test(b.textContent || ''));
  const msgs = [...document.querySelectorAll('div.group')].filter((d) => !d.closest('li'));
  return {
    taDisabled: ta?.disabled ?? null,
    sendDisabled: send?.disabled ?? null,
    sendLabel: send?.textContent.trim().slice(0, 20) || null,
    msgs: msgs.length,
    earlier: earlier?.textContent.trim() || null,
    switchingIndicator: /正在加载会话|loading/i.test(document.body.innerText),
    spinnerCount: document.querySelectorAll('[class*="animate-spin"], [class*="animate-pulse"]').length,
  };
});

R.stateAfterOpen = await uiState();
// wait until textarea enabled, up to 60s, sampling state every 2s
const samples = [];
const t0 = Date.now();
while (Date.now() - t0 < 60000) {
  const st = await uiState();
  samples.push({ atMs: Date.now() - t0, ...st });
  if (!st.taDisabled) break;
  await page.waitForTimeout(2000);
}
R.disabledWaitSamples = samples;
R.enabledAfterMs = samples[samples.length - 1]?.atMs ?? -1;

if (R.enabledAfterMs >= 0) {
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

  const nodes = new Map(profile.nodes.map((n) => [n.id, n.callFrame]));
  const times = [];
  let acc = 0;
  const samples2 = profile.samples || [];
  const deltas = profile.timeDeltas || [];
  for (let i = 0; i < samples2.length; i++) { acc += deltas[i] || 0; times.push(acc); }
  const win = new Map();
  for (let i = 0; i < samples2.length; i++) {
    const cf = nodes.get(samples2[i]);
    if (!cf) continue;
    const fn = `${cf.functionName || '(anon)'} @ ${(cf.url || '').split('/').slice(-2).join('/')}`;
    const w = Math.floor(times[i] / 250) * 250;
    if (!win.has(w)) win.set(w, new Map());
    const m = win.get(w);
    m.set(fn, (m.get(fn) || 0) + 1);
  }
  R.longtaskAttribution = (R.longtasks || []).map((lt) => {
    const agg = new Map();
    for (const k of [Math.floor(lt.t / 250) * 250 - 250, Math.floor(lt.t / 250) * 250, Math.floor(lt.t / 250) * 250 + 250]) {
      const m = win.get(k);
      if (!m) continue;
      for (const [fn, n] of m) agg.set(fn, (agg.get(fn) || 0) + n);
    }
    return { longtask: lt, topFunctions: [...agg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10) };
  });
  const totalAgg = new Map();
  for (const [w, m] of win) { if (w >= 0) for (const [fn, n] of m) totalAgg.set(fn, (totalAgg.get(fn) || 0) + n); }
  R.topOverall = [...totalAgg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);
}

writeFileSync(OUT, JSON.stringify(R, null, 2));
console.log(JSON.stringify({ stateAfterOpen: R.stateAfterOpen, enabledAfterMs: R.enabledAfterMs, samples: R.disabledWaitSamples?.slice(0, 5), streamWallMs: R.streamWallMs, longtasks: R.longtasks }, null, 1));
if (R.longtaskAttribution) {
  console.log('\nper-longtask attribution:');
  for (const a of R.longtaskAttribution) {
    console.log(`  task @${a.longtask.t}ms dur=${a.longtask.d}ms`);
    for (const [fn, n] of a.topFunctions.slice(0, 5)) console.log(`    ${String(n).padStart(4)}  ${fn}`);
  }
  console.log('\noverall top during stream:');
  for (const [fn, n] of R.topOverall.slice(0, 12)) console.log(`  ${String(n).padStart(5)}  ${fn}`);
}
await browser.close();
