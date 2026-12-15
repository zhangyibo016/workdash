#!/usr/bin/env node
/** Definitive stuck-switch diagnosis: Playwright-native WS events + 180s UI sampling. */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1';
const LONG = '20261130_181001_36ad46';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/opencode/perf-stuck2.json';
const R = { console: [], frames: [] };

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) R.console.push(`@${Date.now() - R.t0}ms ${m.type()}: ${m.text().slice(0, 200)}`); });
page.on('pageerror', (e) => R.console.push(`@${Date.now() - R.t0}ms PAGEERROR: ` + String(e).slice(0, 200)));
page.on('websocket', (ws) => {
  R.frames.push({ dir: 'ws', ev: 'open', url: ws.url().slice(0, 60), t: Date.now() - R.t0 });
  ws.on('framereceived', (f) => {
    try {
      const d = JSON.parse(f.payload);
      if (d.id != null && d.error) R.frames.push({ dir: 'in', rpcError: JSON.stringify(d.error).slice(0, 120), t: Date.now() - R.t0 });
      else if (d.method === 'event') { const p = d.params || {}; R.frames.push({ dir: 'ev', ev: p.type || p.event || Object.keys(p)[0], t: Date.now() - R.t0 }); }
    } catch {}
  });
  ws.on('framesent', (f) => {
    try { const d = JSON.parse(f.payload); if (d.method) R.frames.push({ dir: 'out', method: d.method, t: Date.now() - R.t0 }); } catch {}
  });
  ws.on('close', () => R.frames.push({ dir: 'ws', ev: 'closed', t: Date.now() - R.t0 }));
});

const uiState = () => page.evaluate(() => {
  const ta = document.querySelector('textarea');
  const earlier = [...document.querySelectorAll('button')].find((b) => /显示更早/.test(b.textContent || ''));
  const msgs = [...document.querySelectorAll('div.group')].filter((d) => !d.closest('li'));
  const chip = [...document.querySelectorAll('span,div')].map((e) => (e.childNodes.length === 1 ? e.textContent : null)).filter((t) => typeof t === 'string' && /^(connecting|connected|offline|open|error)/i.test(t.trim()));
  return {
    taDisabled: ta?.disabled ?? null,
    msgs: msgs.length,
    earlier: earlier?.textContent.trim() || null,
    chip: chip[chip.length - 1] || null,
    statusLine: (document.body.innerText.match(/New chat · [^\n]+|会话[^\n]{0,20}/) || [null])[0],
  };
});

R.t0 = Date.now();
await page.goto(`${BASE}/chat?session=${LONG}`, { waitUntil: 'domcontentloaded' });
R.samples = [];
let everLoaded = false, everEnabled = false;
while (Date.now() - R.t0 < 180000) {
  const st = await uiState();
  R.samples.push({ atMs: Date.now() - R.t0, ...st });
  if (st.msgs > 0) everLoaded = true;
  if (st.taDisabled === false) everEnabled = true;
  if (everLoaded && everEnabled && st.msgs > 0) break;
  await page.waitForTimeout(2000);
}
R.everLoaded = everLoaded;
R.everEnabled = everEnabled;
R.final = R.samples[R.samples.length - 1];
R.rpcSummary = R.frames.reduce((a, f) => { const k = f.dir + ':' + (f.method || f.ev || f.rpcError || ''); a[k] = (a[k] || 0) + 1; return a; }, {});
R.console = R.console.slice(0, 20);
writeFileSync(OUT, JSON.stringify(R, null, 2));
console.log(JSON.stringify({ everLoaded, everEnabled, final: R.final, rpcSummary: R.rpcSummary, console: R.console, firstFrames: R.frames.slice(0, 40) }, null, 1));
await browser.close();
