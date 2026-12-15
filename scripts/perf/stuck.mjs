#!/usr/bin/env node
/** Diagnose the stuck-switching state after deep-link open of the long session:
 * sample composer enabled/disabled for up to 150s, capture WS frames + console,
 * then (if enabled) profile streaming long tasks. */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1';
const LONG = '20261130_181001_36ad46';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/opencode/perf-stuck.json';
const R = { console: [], wsFrames: [] };

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Network.enable');
await cdp.send('Performance.enable');
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) R.console.push(`${m.type()}: ${m.text().slice(0, 250)}`); });
page.on('pageerror', (e) => R.console.push('PAGEERROR: ' + String(e).slice(0, 250)));

const rpcOut = new Map();
cdp.on('Network.webSocketFrameSent', (f) => {
  try { const d = JSON.parse(f.response.payloadData); if (d.method) { rpcOut.set(d.id, { method: d.method, t: Date.now() }); R.wsFrames.push({ dir: 'out', method: d.method, t: Date.now() - R.t0 }); } } catch {}
});
cdp.on('Network.webSocketFrameReceived', (f) => {
  try {
    const d = JSON.parse(f.response.payloadData);
    if (d.id != null && rpcOut.has(d.id)) {
      const o = rpcOut.get(d.id);
      R.wsFrames.push({ dir: 'in', method: o.method, ms: Date.now() - o.t, error: d.error ? JSON.stringify(d.error).slice(0, 120) : null, t: Date.now() - R.t0 });
    } else if (d.method === 'event') {
      const p = d.params || {};
      R.wsFrames.push({ dir: 'ev', ev: p.type || p.event || Object.keys(p)[0], session: p.session_id || p.sessionId || null, t: Date.now() - R.t0 });
    }
  } catch {}
});

const uiState = () => page.evaluate(() => {
  const ta = document.querySelector('textarea');
  const earlier = [...document.querySelectorAll('button')].find((b) => /显示更早/.test(b.textContent || ''));
  const msgs = [...document.querySelectorAll('div.group')].filter((d) => !d.closest('li'));
  const status = [...document.querySelectorAll('span,div')].map((e) => e.childNodes.length === 1 && e.textContent).filter((t) => typeof t === 'string' && /connect|loading|加载|切换|switch/i.test(t)).slice(0, 4);
  return {
    taDisabled: ta?.disabled ?? null,
    msgs: msgs.length,
    earlier: earlier?.textContent.trim() || null,
    statusHints: status,
    spinners: document.querySelectorAll('[class*="animate-spin"]').length,
  };
});

R.t0 = Date.now();
await page.goto(`${BASE}/chat?session=${LONG}`, { waitUntil: 'domcontentloaded' });
R.samples = [];
let enabled = false;
while (Date.now() - R.t0 < 150000) {
  const st = await uiState();
  R.samples.push({ atMs: Date.now() - R.t0, ...st });
  if (st.taDisabled === false) { enabled = true; break; }
  await page.waitForTimeout(2000);
}
R.enabledAfterMs = enabled ? R.samples[R.samples.length - 1].atMs : null;
R.finalWsSummary = R.wsFrames.reduce((a, f) => { const k = f.dir + ':' + (f.method || f.ev || ''); a[k] = (a[k] || 0) + 1; return a; }, {});
R.rpcLatencies = R.wsFrames.filter((f) => f.dir === 'in' && f.method).map((f) => ({ method: f.method, ms: f.ms, error: f.error }));
R.console = R.console.slice(0, 20);
writeFileSync(OUT, JSON.stringify(R, null, 2));

console.log(JSON.stringify({
  enabledAfterMs: R.enabledAfterMs,
  firstSample: R.samples[0],
  lastSample: R.samples[R.samples.length - 1],
  sampleCount: R.samples.length,
  finalWsSummary: R.finalWsSummary,
  rpcLatencies: R.rpcLatencies,
  console: R.console,
}, null, 1));

if (enabled) {
  // profile streaming in the long session
  await page.evaluate(() => { window.__lt = []; if (!window.__ltObs) window.__ltObs = new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ t: Math.round(e.startTime), d: Math.round(e.duration) }); }); window.__ltObs.observe({ entryTypes: ['longtask'] }); return null; });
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
  const lts = await page.evaluate(() => window.__lt);
  R.stream = { wallMs: Date.now() - tSend, longtasks: lts };
  const nodes = new Map(profile.nodes.map((n) => [n.id, n.callFrame]));
  const times = []; let acc = 0;
  const samples2 = profile.samples || []; const deltas = profile.timeDeltas || [];
  for (let i = 0; i < samples2.length; i++) { acc += deltas[i] || 0; times.push(acc); }
  const win = new Map();
  for (let i = 0; i < samples2.length; i++) {
    const cf = nodes.get(samples2[i]); if (!cf) continue;
    const fn = `${cf.functionName || '(anon)'} @ ${(cf.url || '').split('/').slice(-2).join('/')}`;
    const w = Math.floor(times[i] / 250) * 250;
    if (!win.has(w)) win.set(w, new Map());
    const m = win.get(w); m.set(fn, (m.get(fn) || 0) + 1);
  }
  R.stream.attribution = lts.map((lt) => {
    const agg = new Map();
    for (const k of [Math.floor(lt.t / 250) * 250 - 250, Math.floor(lt.t / 250) * 250, Math.floor(lt.t / 250) * 250 + 250]) {
      const m = win.get(k); if (!m) continue;
      for (const [fn, n] of m) agg.set(fn, (agg.get(fn) || 0) + n);
    }
    return { longtask: lt, topFunctions: [...agg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8) };
  });
  writeFileSync(OUT, JSON.stringify(R, null, 2));
  console.log('\nstream:', JSON.stringify({ wallMs: R.stream.wallMs, longtasks: lts }, null, 1));
  for (const a of R.stream.attribution) {
    console.log(`  task @${a.longtask.t}ms dur=${a.longtask.d}ms`);
    for (const [fn, n] of a.topFunctions.slice(0, 5)) console.log(`    ${String(n).padStart(4)}  ${fn}`);
  }
}
await browser.close();
