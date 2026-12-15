#!/usr/bin/env node
/**
 * Scenario-based baseline measurement for WorkDash chat, production build.
 * Usage: node scripts/perf/scenarios.mjs [--out /tmp/opencode/perf-scenarios.json]
 * Scenarios: idle / long conversation / page switching / dark theme / streaming.
 */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const BASE = getArg('--base', 'http://127.0.0.1');
const LONG_SESSION = getArg('--session', '20261130_181001_36ad46');
const OUT = getArg('--out', '/tmp/opencode/perf-scenarios.json');
const R = { base: BASE, at: new Date().toISOString(), scenarios: {} };

let perfEnabled = false;
async function metrics(cdp) {
  if (!perfEnabled) { await cdp.send('Performance.enable'); perfEnabled = true; }
  const { metrics: m } = await cdp.send('Performance.getMetrics');
  const pick = (n) => m.find((x) => x.name === n)?.value ?? 0;
  return {
    Script: pick('ScriptDuration'), Task: pick('TaskDuration'),
    Layout: pick('LayoutDuration'), RecalcStyle: pick('RecalcStyleDuration'),
    Heap: pick('JSHeapUsedSize'), HeapTotal: pick('JSHeapTotalSize'),
    Nodes: pick('Nodes'), Listeners: pick('JSEventListeners'),
  };
}
const delta = (a, b, s) => ({
  Script: +(b.Script - a.Script).toFixed(3),
  Task: +(b.Task - a.Task).toFixed(3),
  Layout: +(b.Layout - a.Layout).toFixed(3),
  RecalcStyle: +(b.RecalcStyle - a.RecalcStyle).toFixed(3),
  HeapMB: +(b.Heap / 1048576).toFixed(1),
  HeapTotalMB: +(b.HeapTotal / 1048576).toFixed(1),
  Nodes: b.Nodes, Listeners: b.Listeners,
  scriptCpuPct: +(((b.Script - a.Script) / s) * 100).toFixed(2),
  taskCpuPct: +(((b.Task - a.Task) / s) * 100).toFixed(2),
});
async function domCounters(cdp) {
  try { const r = await cdp.send('Memory.getDOMCounters'); return { nodes: r.nodes, docs: r.documents, listeners: r.jsEventListeners }; } catch { return null; }
}
async function windowIdle(cdp, page, seconds) {
  const a = await metrics(cdp);
  await page.waitForTimeout(seconds * 1000);
  const b = await metrics(cdp);
  return delta(a, b, seconds);
}
async function profile(cdp, page, seconds, topN = 18) {
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 10 });
  await cdp.send('Profiler.start');
  await page.waitForTimeout(seconds * 1000);
  const { profile: p } = await cdp.send('Profiler.stop');
  const byId = new Map(p.nodes.map((n) => [n.id, n.callFrame]));
  const self = new Map();
  const total = p.samples?.length || 0;
  for (const s of p.samples || []) {
    const cf = byId.get(s); if (!cf) continue;
    const key = `${cf.functionName || '(anon)'} @ ${(cf.url || '').split('/').slice(-2).join('/')}:${cf.lineNumber + 1}`;
    self.set(key, (self.get(key) || 0) + 1);
  }
  return {
    samples: total,
    top: [...self.entries()].sort((x, y) => y[1] - x[1]).slice(0, topN)
      .map(([fn, n]) => ({ fn, pct: +((n / total) * 100).toFixed(1) })),
  };
}
async function longtasks(page, enable) {
  await page.evaluate((on) => {
    if (on) {
      window.__lt = [];
      if (!window.__ltObs) {
        window.__ltObs = new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ t: Math.round(e.startTime), d: Math.round(e.duration) }); });
      }
      window.__ltObs.observe({ entryTypes: ['longtask'] });
    } else if (window.__ltObs) window.__ltObs.disconnect();
  }, enable);
}
const sumLT = (page) => page.evaluate(() => ({ n: window.__lt?.length ?? 0, ms: (window.__lt || []).reduce((m, x) => m + x.d, 0), worst: Math.max(0, ...(window.__lt || []).map((x) => x.d)), over: (window.__lt || []).filter((x) => x.d > 100).length }));

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
page.on('pageerror', (e) => (R.pageErrors ||= []).push(String(e).slice(0, 200)));

const openChat = async (extra = '') => {
  await page.goto(`${BASE}/chat${extra}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(6000);
};

// ---------- S1: idle, light theme, connected ----------
await openChat();
R.scenarios.chatConnected = await page.evaluate(() => document.body.innerText.slice(0, 150));
R.scenarios.idleLight = await windowIdle(cdp, page, 25);
R.scenarios.idleLight.dom = await domCounters(cdp);
R.scenarios.idleLight.animations = await page.evaluate(() => document.getAnimations().map((a) => {
  const t = a.effect?.target;
  return `${a.constructor.name}:${a.playState} ${t ? t.tagName.toLowerCase() + '.' + String(t.className).split(' ').slice(0, 2).join('.') : ''} ${a.animationName || ''}`;
}));
R.scenarios.idleLight.profile = await profile(cdp, page, 10);

// ---------- S2: longest conversation ----------
const t0 = Date.now();
await openChat(`?session=${LONG_SESSION}`);
await longtasks(page, true); // observer must be (re)installed after navigation
R.scenarios.longConv = {};
R.scenarios.longConv.openWallMs = Date.now() - t0;
const loadSample = await page.evaluate(() => ({
  bubbles: document.querySelectorAll('[class*="message"], [class*="bubble"]').length,
  text: document.body.innerText.slice(0, 200),
}));
await page.waitForTimeout(14000); // let transcript fully load
R.scenarios.longConv.afterLoad = await windowIdle(cdp, page, 20);
R.scenarios.longConv.dom = await domCounters(cdp);
R.scenarios.longConv.ltheader = await sumLT(page);
R.scenarios.longConv.ltdetail = await page.evaluate(() => window.__lt.slice(0, 20));
R.scenarios.longConv.rows = await page.evaluate(() => ({
  bubbles: document.querySelectorAll('[class*="bubble"], article, .msg').length,
  allTextLen: document.body.innerText.length,
}));
R.scenarios.longConv.loadSample = loadSample;
R.scenarios.longConv.profile = await profile(cdp, page, 10);

// ---------- S3: switch conversation (this -> another big one) ----------
await page.goto(`${BASE}/chat?session=20261203_111427_c81990`, { waitUntil: 'domcontentloaded' });
await longtasks(page, true);
const t1 = Date.now();
await page.waitForTimeout(8000);
R.scenarios.switchConv = { wallMs: Date.now() - t1, ...(await sumLT(page)) };
R.scenarios.switchConv.heapAfter = (await metrics(cdp)).Heap / 1048576 | 0;
R.scenarios.switchConv.dom = await domCounters(cdp);
await longtasks(page, false);

// ---------- S4: page switching ----------
R.scenarios.pageSwitch = { rounds: [] };
for (let i = 0; i < 3; i++) {
  const a = await metrics(cdp);
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await longtasks(page, true);
  await page.waitForTimeout(2500);
  const mid = await metrics(cdp);
  await page.goto(`${BASE}/chat?session=${LONG_SESSION}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await longtasks(page, true);
  await page.waitForTimeout(2500);
  const b = await metrics(cdp);
  const lt = await sumLT(page);
  R.scenarios.pageSwitch.rounds.push({ home: delta(a, mid, 2.5), backToChat: delta(mid, b, 2.5), longtasks: lt });
  await longtasks(page, false);
}
// idle right after returning (the earlier RecalcStyle burst)
R.scenarios.pageSwitch.idleAfter = await windowIdle(cdp, page, 15);
R.scenarios.pageSwitch.idleAfterProfile = await profile(cdp, page, 10);
R.scenarios.pageSwitch.domAfter = await domCounters(cdp);

// ---------- S5: dark theme (StarField on) ----------
await page.evaluate(() => localStorage.setItem('wd-v3-theme', 'dark'));
await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(6000);
R.scenarios.darkTheme = {};
R.scenarios.darkTheme.themeAttr = await page.evaluate(() => document.documentElement.dataset.v3theme);
R.scenarios.darkTheme.rafTickTest = await page.evaluate(() => new Promise((res) => {
  let t = 0; const s = performance.now();
  const loop = () => { t++; performance.now() - s < 5000 ? requestAnimationFrame(loop) : res({ ticks: t, fps: t / 5 }); };
  requestAnimationFrame(loop);
}));
R.scenarios.darkTheme.idle = await windowIdle(cdp, page, 15);
R.scenarios.darkTheme.profile = await profile(cdp, page, 10);
R.scenarios.darkTheme.dom = await domCounters(cdp);
await page.evaluate(() => localStorage.removeItem('wd-v3-theme'));

// ---------- S6: streaming (send one tiny message) ----------
await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(8000);
const ta = await page.$('textarea');
if (ta) {
  await longtasks(page, true);
  await ta.fill('Reply with exactly one word: pong. No other text.');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(25000);
  R.scenarios.streaming = { ...(await sumLT(page)) };
  R.scenarios.streaming.ltdetail = await page.evaluate(() => window.__lt.slice(0, 25));
  R.scenarios.streaming.heapAfterMB = +(((await metrics(cdp)).Heap) / 1048576).toFixed(1);
  R.scenarios.streaming.tail = await page.evaluate(() => document.body.innerText.slice(-400));
  // idle right after streaming settles
  R.scenarios.streaming.idleAfter = await windowIdle(cdp, page, 15);
} else { R.scenarios.streaming = { error: 'no textarea' }; }
await longtasks(page, false);

writeFileSync(OUT, JSON.stringify(R, null, 2));
const show = (name, d) => console.log(`\n### ${name}\n` + JSON.stringify(d, null, 1));
show('idleLight', R.scenarios.idleLight);
show('longConv', { openWallMs: R.scenarios.longConv.openWallMs, ltheader: R.scenarios.longConv.ltheader, afterLoad: R.scenarios.longConv.afterLoad, rows: R.scenarios.longConv.rows, dom: R.scenarios.longConv.dom });
show('switchConv', R.scenarios.switchConv);
show('pageSwitch', { rounds: R.scenarios.pageSwitch.rounds, idleAfter: R.scenarios.pageSwitch.idleAfter, domAfter: R.scenarios.pageSwitch.domAfter });
show('darkTheme', { themeAttr: R.scenarios.darkTheme.themeAttr, raf: R.scenarios.darkTheme.rafTickTest, idle: R.scenarios.darkTheme.idle, dom: R.scenarios.darkTheme.dom });
show('streaming', R.scenarios.streaming);
console.log('\nIDLE PROFILE TOP (light):'); for (const t of R.scenarios.idleLight.profile.top.slice(0, 8)) console.log(`  ${t.pct}%  ${t.fn}`);
console.log('\nLONG CONV PROFILE TOP:'); for (const t of R.scenarios.longConv.profile.top.slice(0, 8)) console.log(`  ${t.pct}%  ${t.fn}`);
console.log('\nDARK PROFILE TOP:'); for (const t of R.scenarios.darkTheme.profile.top.slice(0, 8)) console.log(`  ${t.pct}%  ${t.fn}`);
console.log('\nAFTER-SWITCH PROFILE TOP:'); for (const t of R.scenarios.pageSwitch.idleAfterProfile.top.slice(0, 8)) console.log(`  ${t.pct}%  ${t.fn}`);
console.log(`\nfull: ${OUT}`);
await browser.close();
