#!/usr/bin/env node
/** Precise stability probe v2: verify each session switch actually opens the
 * target conversation; capture WS RPC traffic; measure latencies. */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1';
const LONG = '20261130_181001_36ad46';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/opencode/perf-stability2.json';
const R = { at: new Date().toISOString(), ops: [], ws: [], console: [] };

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Network.enable');
await cdp.send('Performance.enable');

page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) R.console.push(`${m.type()}: ${m.text().slice(0, 200)}`); });
page.on('pageerror', (e) => R.console.push('PAGEERROR: ' + String(e).slice(0, 200)));
const rpcOut = new Map(); // id -> {method, t}
const rpcIn = [];
cdp.on('Network.webSocketFrameSent', (f) => {
  try { const d = JSON.parse(f.response.payloadData); if (d.method) { rpcOut.set(d.id, { method: d.method, t: Date.now() }); R.ws.push({ dir: 'out', method: d.method, id: d.id }); } } catch {}
});
cdp.on('Network.webSocketFrameReceived', (f) => {
  try {
    const d = JSON.parse(f.response.payloadData);
    if (d.id != null && rpcOut.has(d.id)) {
      const o = rpcOut.get(d.id);
      rpcIn.push({ method: o.method, ms: Date.now() - o.t, error: d.error ? JSON.stringify(d.error).slice(0, 150) : null });
    } else if (d.method === 'event') {
      const p = d.params || {};
      R.ws.push({ dir: 'in', ev: p.type || p.event || Object.keys(p)[0] });
    }
  } catch {}
});

// in-page helpers
const readState = () => page.evaluate(() => {
  const scroll = document.querySelector('[class*="ScrollArea"] [data-radix-scroll-area-viewport], [data-radix-scroll-area-viewport]');
  const container = scroll || document.body;
  const bubbles = container.querySelectorAll('div.group').length;
  const earlier = [...container.querySelectorAll('button')].find((b) => /显示更早/.test(b.textContent));
  const activeRow = [...document.querySelectorAll('li button')].find((b) => {
    const div = b.parentElement?.parentElement;
    return div && /bg-\[var\(--surface-container-high\)\]/.test(div.className) && /›/.test(b.textContent);
  });
  const header = [...container.querySelectorAll('h3')].map((h) => h.textContent).join(',');
  return {
    bubbles,
    earlier: earlier ? earlier.textContent.trim() : null,
    activeRow: activeRow ? activeRow.textContent.slice(0, 50).replace(/\n/g, ' ') : null,
    empty: header.includes('Ask Hermes anything'),
    textLen: container.innerText.length,
    firstText: container.innerText.slice(0, 120).replace(/\n/g, ' | '),
  };
});
const waitStable = async (ms, win = 600, max = 60000) => {
  const t0 = Date.now(); let last = '', since = 0;
  while (Date.now() - t0 < max) {
    const cur = JSON.stringify(await readState());
    if (cur === last) { since += win; if (since >= ms) return Date.now() - t0; } else since = 0;
    last = cur; await page.waitForTimeout(win);
  }
  return -1;
};

// ---------- 1) deep link to the 561-msg session ----------
const t1 = Date.now();
await page.goto(`${BASE}/chat?session=${LONG}`, { waitUntil: 'domcontentloaded' });
const settle1 = await waitStable(3000, 700, 90000);
R.ops.push({ op: 'deeplink-561', wallMs: Date.now() - t1, settleMs: settle1, state: await readState() });

// ---------- 2) deep link to another session, verify switch ----------
const t2 = Date.now();
await page.goto(`${BASE}/chat?session=20261203_111427_c81990`, { waitUntil: 'domcontentloaded' });
const settle2 = await waitStable(3000, 700, 90000);
R.ops.push({ op: 'deeplink-274', wallMs: Date.now() - t2, settleMs: settle2, state: await readState() });

// ---------- 3) back to 561 ----------
const t3 = Date.now();
await page.goto(`${BASE}/chat?session=${LONG}`, { waitUntil: 'domcontentloaded' });
const settle3 = await waitStable(3000, 700, 90000);
R.ops.push({ op: 'deeplink-561-again', wallMs: Date.now() - t3, settleMs: settle3, state: await readState() });

// ---------- 4) click-switch via sidebar (recent rows), 4 round trips ----------
const clickRow = (n) => page.evaluate((n) => {
  const rows = [...document.querySelectorAll('li button')].filter((b) => b.closest('li')?.querySelector('button'));
  const btns = [...document.querySelectorAll('li button')].filter((b) => {
    const d = b.parentElement?.parentElement;
    return d && d.className.includes('group flex');
  });
  const row = btns[n];
  if (row) { row.click(); return row.textContent.slice(0, 40).replace(/\n/g, ' '); }
  return null;
}, n);

for (let i = 0; i < 4; i++) {
  const t = Date.now();
  const clicked = await clickRow(i % 2 === 0 ? 0 : 1);
  const settle = await waitStable(2500, 600, 60000);
  const st = await readState();
  R.ops.push({ op: `sidebar-click-${i % 2 === 0 ? 'row0' : 'row1'}`, clicked, wallMs: Date.now() - t, settleMs: settle, state: st });
}

// ---------- 5) rapid double click (row0 then row1 after 400ms) ----------
const t5 = Date.now();
await page.evaluate(() => {
  const btns = [...document.querySelectorAll('li button')].filter((b) => {
    const d = b.parentElement?.parentElement;
    return d && d.className.includes('group flex');
  });
  if (btns[0]) btns[0].click();
  setTimeout(() => { if (btns[1]) btns[1].click(); }, 400);
  return null;
});
const settle5 = await waitStable(3500, 600, 60000);
R.ops.push({ op: 'rapid-double-click', wallMs: Date.now() - t5, settleMs: settle5, state: await readState() });

// ---------- 6) model switch ----------
const t6 = Date.now();
let mop = { op: 'model-switch' };
try {
  const btns = await page.$$('[class*="ModelPicker"] button, button[title*="模型"], button[title*="model"]');
  let picker = btns[0];
  if (!picker) {
    // fallback: the composer header button labeled default
    picker = await page.evaluateHandle(() => [...document.querySelectorAll('button')].find((b) => /^default$/i.test(b.textContent.trim())));
  }
  if (picker && (await picker.innerText()).trim()) {
    mop.label = (await picker.innerText()).trim().slice(0, 30);
    await picker.click();
    await page.waitForTimeout(600);
    mop.menu = await page.evaluate(() => {
      const opts = [...document.querySelectorAll('[role="option"], [role="menuitem"], [cmdk-item], [data-value]')];
      return opts.slice(0, 25).map((o) => o.textContent.slice(0, 40).replace(/\n/g, ' '));
    });
    const picked = await page.evaluate(() => {
      const opts = [...document.querySelectorAll('[role="option"], [role="menuitem"], [cmdk-item], [data-value]')];
      const sel = opts.find((o) => /selected|current|check/i.test(o.className)) || opts[0];
      const other = opts.find((o) => o !== sel) || opts[1];
      if (other) { other.click(); return other.textContent.slice(0, 50).replace(/\n/g, ' '); }
      return null;
    });
    mop.picked = picked;
    mop.settleMs = await waitStable(3000, 700, 45000);
    mop.after = await readState();
  } else mop.error = 'picker not found';
} catch (e) { mop.error = String(e).slice(0, 150); }
mop.wallMs = Date.now() - t6;
R.ops.push(mop);

// ---------- 7) send message in whatever session is open ----------
const t7 = Date.now();
let sop = { op: 'send-message' };
try {
  const ta = await page.$('textarea');
  if (ta) {
    await ta.fill('Reply with exactly one word: pong');
    await page.keyboard.press('Enter');
    const ts = Date.now();
    let first = -1;
    while (Date.now() - ts < 90000) {
      const st = await readState();
      if (!st.empty && st.bubbles > 0 && (await page.evaluate(() => /pong/i.test(document.body.innerText.slice(-2000)))) && Date.now() - ts > 1500) { first = Date.now() - ts; break; }
      await page.waitForTimeout(500);
    }
    sop.firstResponseMs = first;
    sop.settleMs = await waitStable(2500, 600, 30000);
    sop.state = await readState();
  } else sop.error = 'textarea disabled/missing';
} catch (e) { sop.error = String(e).slice(0, 150); }
sop.wallMs = Date.now() - t7;
R.ops.push(sop);

R.rpcLatencies = rpcIn;
R.rpcSummary = rpcIn.reduce((acc, r) => { (acc[r.method] ||= { n: 0, total: 0, max: 0, errors: 0 }); acc[r.method].n++; acc[r.method].total += r.ms; acc[r.method].max = Math.max(acc[r.method].max, r.ms); if (r.error) acc[r.method].errors++; return acc; }, {});
R.eventCounts = R.ws.reduce((a, w) => { if (w.dir === 'in') { a[w.ev] = (a[w.ev] || 0) + 1; } return a; }, {});
R.console = R.console.slice(0, 15);
writeFileSync(OUT, JSON.stringify(R, null, 2));
const brief = R.ops.map((o) => ({ op: o.op, settleMs: o.settleMs, bubbles: o.state?.bubbles, empty: o.state?.empty, earlier: o.state?.earlier, active: o.state?.activeRow, clicked: o.clicked, picked: o.picked, label: o.label, firstResponseMs: o.firstResponseMs, error: o.error }));
console.log(JSON.stringify({ ops: brief, rpcSummary: R.rpcSummary, eventCounts: R.eventCounts, console: R.console }, null, 1));
await browser.close();
