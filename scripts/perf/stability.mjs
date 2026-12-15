#!/usr/bin/env node
/** Stability + interaction-latency probe for /chat against production.
 * Real UI path: sidebar clicks, model picker, composer send. Captures WS frames,
 * console errors, per-op latency, longtasks. */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/opencode/perf-stability.json';
const R = { at: new Date().toISOString(), ops: [], ws: [], console: [], notes: [] };

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Performance.enable');

page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) R.console.push(`${m.type()}: ${m.text().slice(0, 250)}`); });
page.on('pageerror', (e) => R.console.push('PAGEERROR: ' + String(e).slice(0, 250)));
cdp.on('Network.webSocketFrameReceived', (f) => {
  try {
    const d = JSON.parse(f.response.payloadData);
    if (d.method === 'event') {
      const inner = d.params || {};
      R.ws.push({ dir: 'in', type: inner.type || inner.event || Object.keys(inner)[0], t: Date.now() });
    } else if (d.error) R.ws.push({ dir: 'in', rpcError: JSON.stringify(d.error).slice(0, 200), id: d.id, t: Date.now() });
  } catch { /* non-JSON frame */ }
});
cdp.on('Network.webSocketFrameSent', (f) => {
  try { const d = JSON.parse(f.response.payloadData); if (d.method) R.ws.push({ dir: 'out', method: d.method, id: d.id, t: Date.now() }); } catch {}
});
cdp.on('Network.webSocketClosed', () => R.ws.push({ dir: 'closed', t: Date.now() }));
cdp.on('Network.webSocketCreated', (e) => R.notes.push('WS created: ' + e.url?.slice(0, 80)));

const m = async () => {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const p = (n) => metrics.find((x) => x.name === n)?.value ?? 0;
  return { Script: p('ScriptDuration'), Heap: p('JSHeapUsedSize'), Nodes: p('Nodes') };
};
const ltReset = () => page.evaluate(() => {
  window.__lt = [];
  if (!window.__ltObs) window.__ltObs = new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ t: Math.round(e.startTime), d: Math.round(e.duration) }); });
  window.__ltObs.observe({ entryTypes: ['longtask'] });
  return null;
});
const ltRead = () => page.evaluate(() => ({ n: window.__lt?.length ?? 0, ms: (window.__lt || []).reduce((a, x) => a + x.d, 0), worst: Math.max(0, ...(window.__lt || []).map((x) => x.d)) }));

const statusText = () => page.evaluate(() => {
  const chip = document.querySelector('[class*="StatusChip"], [class*="status-chip"]');
  const txt = [...document.querySelectorAll('button, span, div')].map((e) => e.childNodes.length === 1 && e.textContent).filter((t) => typeof t === 'string' && /connect|offline|error|reconnect/i.test(t));
  return { chip: chip?.textContent || null, badge: txt[0] || null, header: document.body.innerText.slice(0, 120) };
});
const bodyLen = () => page.evaluate(() => document.body.innerText.length);
const stableFor = async (ms, win = 700, max = 45000) => {
  const t0 = Date.now(); let last = '', since = 0;
  while (Date.now() - t0 < max) {
    const cur = (await bodyLen()) + '|' + JSON.stringify(await statusText()).slice(0, 60);
    if (cur === last) { since += win; if (since >= ms) return Date.now() - t0; } else since = 0;
    last = cur;
    await page.waitForTimeout(win);
  }
  return -1;
};

await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
R.initialConnectMs = await stableFor(2500, 600, 60000);
R.initialStatus = await statusText();
R.sessionRowCount = await page.evaluate(() => document.querySelectorAll('li button').length);

// find sidebar rows by date text
const findRow = async (needle) => page.evaluate((needle) => {
  const rows = [...document.querySelectorAll('li button')];
  const row = rows.find((b) => (b.innerText || '').includes(needle));
  if (!row) return null;
  row.scrollIntoView();
  return { text: row.innerText.slice(0, 80).replace(/\n/g, ' | ') };
}, needle);

// ---------- op1: open the 561-msg session (Nov 30) ----------
await ltReset();
const t1 = Date.now();
const row1 = await findRow('Nov 30');
if (row1) {
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll('li button')];
    const row = rows.find((b) => (b.innerText || '').includes('Nov 30'));
    row.click();
    return null;
  });
  const settle = await stableFor(3000, 600, 60000);
  R.ops.push({ op: 'open-561msg-session', found: row1, wallMs: Date.now() - t1, settleMs: settle, longtasks: await ltRead(), bodyLen: await bodyLen(), status: await statusText() });
} else R.ops.push({ op: 'open-561msg-session', error: 'row not found' });

// ---------- op2: switch to another session (Dec 03) ----------
await ltReset();
const t2 = Date.now();
const row2 = await findRow('Dec 03');
if (row2) {
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll('li button')];
    const row = rows.find((b) => (b.innerText || '').includes('Dec 03'));
    row.click();
    return null;
  });
  const settle = await stableFor(3000, 600, 60000);
  R.ops.push({ op: 'switch-to-Dec03', found: row2, wallMs: Date.now() - t2, settleMs: settle, longtasks: await ltRead(), bodyLen: await bodyLen() });
} else R.ops.push({ op: 'switch-to-Dec03', error: 'row not found' });

// ---------- op3: rapid double switch (the user's failure mode) ----------
await ltReset();
const t3 = Date.now();
await page.evaluate(() => {
  const rows = [...document.querySelectorAll('li button')];
  const a = rows.find((b) => (b.innerText || '').includes('Nov 30'));
  const b = rows.find((x) => (x.innerText || '').includes('Dec 03'));
  if (a) a.click();
  setTimeout(() => { if (b) b.click(); }, 400);
  return null;
});
const settle3 = await stableFor(4000, 600, 60000);
R.ops.push({ op: 'rapid-double-switch', wallMs: Date.now() - t3, settleMs: settle3, longtasks: await ltRead(), finalStatus: await statusText() });
// which session is active now? check highlighted row
R.ops[R.ops.length - 1].activeRow = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('li button')];
  const act = rows.find((b) => /selected|active|current/.test(b.className) || b.getAttribute('aria-current') === 'true');
  return act ? act.innerText.slice(0, 80).replace(/\n/g, ' | ') : null;
});

// ---------- op4: model switch ----------
await ltReset();
const t4 = Date.now();
let modelOp = { op: 'model-switch' };
try {
  const btn = await page.$('button[title*="odel"], [class*="ModelPicker"] button, button:has-text("default")');
  if (btn) {
    modelOp.pickerLabel = (await btn.innerText()).slice(0, 40);
    await btn.click();
    await page.waitForTimeout(800);
    // pick a different model option
    const picked = await page.evaluate(() => {
      const opts = [...document.querySelectorAll('[role="option"], [role="menuitem"], [class*="ModelPicker"] li button')];
      const other = opts.find((o) => !o.className.includes('selected') && !o.className.includes('check'));
      if (!other) return null;
      other.click();
      return other.innerText.slice(0, 60).replace(/\n/g, ' | ');
    });
    modelOp.picked = picked;
    modelOp.settleMs = await stableFor(3000, 600, 45000);
  } else modelOp.error = 'picker button not found';
} catch (e) { modelOp.error = String(e).slice(0, 200); }
modelOp.wallMs = Date.now() - t4;
modelOp.longtasks = await ltRead();
R.ops.push(modelOp);

// ---------- op5: send a message ----------
await ltReset();
const t5 = Date.now();
let sendOp = { op: 'send-message' };
try {
  const ta = await page.$('textarea');
  if (ta) {
    await ta.fill('Reply with exactly one word: pong');
    await page.keyboard.press('Enter');
    // wait for assistant text to appear
    let got = -1;
    const tSend = Date.now();
    while (Date.now() - tSend < 60000) {
      const txt = await page.evaluate(() => document.body.innerText);
      if (/pong/i.test(txt.slice(-3000)) && Date.now() - tSend > 2000) { got = Date.now() - tSend; break; }
      await page.waitForTimeout(500);
    }
    sendOp.firstResponseMs = got;
    sendOp.settleMs = await stableFor(3000, 600, 30000);
  } else sendOp.error = 'no textarea';
} catch (e) { sendOp.error = String(e).slice(0, 200); }
sendOp.wallMs = Date.now() - t5;
sendOp.longtasks = await ltRead();
R.ops.push(sendOp);

// ---------- final memory ----------
R.final = { heapMB: +(((await m()).Heap) / 1048576).toFixed(1), dom: await (async () => { try { const r = await cdp.send('Memory.getDOMCounters'); return { nodes: r.nodes, listeners: r.jsEventListeners }; } catch {} })() };
R.wsSummary = R.ws.reduce((acc, f) => { const k = f.dir + ':' + (f.type || f.method || f.rpcError || ''); acc[k] = (acc[k] || 0) + 1; return acc; }, {});

writeFileSync(OUT, JSON.stringify(R, null, 2));
console.log(JSON.stringify({ initialConnectMs: R.initialConnectMs, sessionRowCount: R.sessionRowCount, ops: R.ops, final: R.final, wsSummary: R.wsSummary, consoleErrCount: R.console.length, console: R.console.slice(0, 12) }, null, 1));
await browser.close();
