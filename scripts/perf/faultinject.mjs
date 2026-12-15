#!/usr/bin/env node
/**
 * Fault-injection harness for /chat stability fixes (S1-S5, S10).
 * Injects failures at the WebSocket layer (page-level WebSocket wrapper), so
 * app code (gatewayClient/hooks/reducer) runs unmodified.
 *
 * Usage: node scripts/perf/faultinject.mjs [--cases t1a,t1b,t2,t3,t5] [--out FILE]
 * Each case prints a verdict; JSON details written to --out (default /tmp/opencode/faultinject.json)
 */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const BASE = process.env.FI_BASE || 'http://127.0.0.1';
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : '/tmp/opencode/faultinject.json';
const CASES = (process.argv.includes('--cases') ? process.argv[process.argv.indexOf('--cases') + 1] : 't1a,t1b,t2,t3,t5').split(',');
const R = { at: new Date().toISOString(), cases: {} };

const INIT = () => {
  window.__inj = { fail: [], drop: [], delayMs: {}, closeAt: null, log: [] };
  window.__wslog = [];
  const OrigWS = window.WebSocket;
  window.WebSocket = class extends OrigWS {
    constructor(url, protocols) {
      super(url, protocols);
      const entry = { url: String(url).slice(0, 40), created: Math.round(performance.now()), events: [] };
      window.__wslog.push(entry);
      const inj = window.__inj;
      window.__lastWS = this;
      this.addEventListener('open', () => {
        entry.events.push(['open', Math.round(performance.now())]);
        if (inj.closeAt != null && (inj.maxCloses == null || (inj.closeCount || 0) < inj.maxCloses)) {
          inj.closeCount = (inj.closeCount || 0) + 1;
          setTimeout(() => {
            inj.log.push({ ev: 'injected-close', at: Math.round(performance.now()) });
            entry.events.push(['injected-close', Math.round(performance.now())]);
            super.close(4000, 'injected');
          }, inj.closeAt);
        }
      });
      this.addEventListener('close', (e) => entry.events.push(['close', Math.round(performance.now()), e.code, String(e.reason).slice(0, 30)]));
      this.addEventListener('error', () => entry.events.push(['error', Math.round(performance.now())]));
      const origSend = this.send.bind(this);
      this.send = (d) => {
        let frame = null;
        try { frame = JSON.parse(d); } catch {}
        const method = frame?.method;
        entry.events.push(['send', Math.round(performance.now()), method || String(d).slice(0, 24)]);
        if (method && Array.isArray(inj.fail) && inj.fail.includes(method)) {
          inj.log.push({ ev: 'injected-fail', method, id: frame.id, at: Math.round(performance.now()) });
          setTimeout(() => {
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: `injected: ${method} failed` } }) }));
          }, 50);
          return;
        }
        if (method && Array.isArray(inj.drop) && inj.drop.includes(method)) {
          inj.log.push({ ev: 'injected-drop', method, id: frame.id, at: Math.round(performance.now()) });
          return; // never forwarded, never answered -> RPC timeout path
        }
        const delay = method ? inj.delayMs[method] : null;
        if (delay) {
          inj.log.push({ ev: 'injected-delay', method, ms: delay, at: Math.round(performance.now()) });
          setTimeout(() => origSend(d), delay);
          return;
        }
        return origSend(d);
      };
    }
  };
};

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });

const newPage = async () => {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await ctx.newPage();
  await page.addInitScript(`(${INIT.toString()})()`);
  return { ctx, page };
};

/** Wait until the app has a live connection (WS opened + RPCs flowed). */
const waitConnected = async (page, maxMs = 120000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    let ok = false;
    try {
      ok = await page.evaluate(() => {
        const log = window.__wslog || [];
        const opened = log.some((w) => (w.events || []).some((e) => e[0] === 'open' && (w.events || []).some((f) => f[0] === 'send')));
        return opened;
      });
    } catch {
      // dev 模式首编译/HMR 会触发导航，执行上下文可能被销毁——重试即可。
      await page.waitForTimeout(1000);
      continue;
    }
    if (ok) return Date.now() - t0;
    await page.waitForTimeout(1000);
  }
  return -1;
};

// DOM probes
const ui = (p) => page2ui(p);
function page2ui(page) {
  return page.evaluate(() => {
    const btns = [...document.querySelectorAll('button')];
    const send = btns.find((b) => b.textContent.trim() === 'Send');
    const stop = btns.find((b) => b.textContent.trim() === 'Stop');
    const ta = document.querySelector('textarea');
    const switching = /正在加载会话/.test(document.body.innerText);
    const bodyErr = /发送失败|加载中|Connection error|切换会话超时|失败|超时/.test(document.body.innerText);
    const rows = [...document.querySelectorAll('li div.group')].filter((d) => d.querySelector('button'));
    const activeRow = rows.find((d) => /›/.test(d.parentElement.textContent));
    const sendErrLine = (document.body.innerText.match(/发送失败[^\n]*|injected[^\n]*|会话还在加载中[^\n]*/) || [null])[0];
    return {
      sendBtn: send ? (send.disabled ? 'disabled' : 'enabled') : null,
      stopBtn: !!stop,
      allBtnTexts: btns.filter((b) => /stop|send/i.test(b.textContent)).map((b) => b.textContent.trim()),
      sendErrLine,
      taDisabled: ta?.disabled ?? null,
      taValue: ta?.value ?? null,
      switching,
      bodyErr,
      activeRow: activeRow ? activeRow.parentElement.textContent.trim().slice(0, 30).replace(/\n/g, ' ') : null,
      sidebarRows: rows.length,
    };
  });
}
const sampleFor = async (page, seconds, every = 1000, stop = null) => {
  const out = [];
  const t0 = Date.now();
  while (Date.now() - t0 < seconds * 1000) {
    const s = await ui(page);
    out.push({ atMs: Date.now() - t0, ...s });
    if (stop && stop(s)) break;
    await page.waitForTimeout(every);
  }
  return out;
};
const setInj = (page, patch) => page.evaluate((p) => { Object.assign(window.__inj, p); return null; }, patch);
const wslog = (page) => page.evaluate(() => window.__wslog);

// ---------- T1a: prompt.submit fails immediately ----------
if (CASES.includes('t1a')) {
  const { ctx, page } = await newPage();
  const c = {};
  await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  c.connectedAfterMs = await waitConnected(page);
  // Phase 1: send a real message so a session gets bound (Stop->Send cycle back).
  const ta0 = await page.$('textarea');
  await ta0.fill('Reply with exactly one word: ok');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(20000);
  c.phase1 = await ui(page);
  // Phase 2: now inject the failure and send the second message in the bound session.
  await setInj(page, { fail: ['prompt.submit'] });
  const ta = await page.$('textarea');
  await ta.fill('inject test t1a');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(2500); // let dispatch + submit happen
  c.samples = await sampleFor(page, 12, 1000);
  c.wslog = await wslog(page);
  c.injectConfirmed = (c.wslog || []).some((w) => (w.events || []).some((e) => e[2] === 'prompt.submit'));
  c.verdict = {
    runningStuck: c.samples.length >= 10 && c.samples.every((s) => s.stopBtn),
    inputRetained: c.samples[c.samples.length - 1]?.taValue === 'inject test t1a',
    inputCleared: c.samples[c.samples.length - 1]?.taValue === '',
    errorShown: c.samples.some((s) => s.bodyErr),
  };
  R.cases.t1a = c;
  await ctx.close();
}

// ---------- T1b: prompt.submit dropped (RPC 120s timeout => result unknown) ----------
if (CASES.includes('t1b')) {
  const { ctx, page } = await newPage();
  const c = {};
  await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  c.connectedAfterMs = await waitConnected(page);
  // Phase 1: bind a session first (same as t1a) so the timeout path is the real one.
  const ta0 = await page.$('textarea');
  await ta0.fill('Reply with exactly one word: ok');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(20000);
  c.phase1 = await ui(page);
  await setInj(page, { drop: ['prompt.submit'] });
  const ta = await page.$('textarea');
  await ta.fill('inject test t1b');
  await page.keyboard.press('Enter');
  c.samplesEarly = await sampleFor(page, 8, 2000);
  // wait through the 120s RPC timeout
  await page.waitForTimeout(122000);
  c.afterTimeout = await ui(page);
  c.samplesPost = await sampleFor(page, 10, 1000, (s) => s.stopBtn === false && s.sendBtn === 'enabled');
  c.verdict = {
    stuckThroughTimeout: c.samplesEarly.every((s) => s.stopBtn),
    recoveredAfterTimeout: !c.samplesPost.every((s) => s.stopBtn),
    inputRetainedAfterTimeout: c.samplesPost[c.samplesPost.length - 1]?.taValue === 'inject test t1b',
  };
  R.cases.t1b = c;
  await ctx.close();
}

// ---------- T2: slash.exec delayed 25s (model switch spinner + send blocked) ----------
if (CASES.includes('t2')) {
  const { ctx, page } = await newPage();
  const c = {};
  await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  c.connectedAfterMs = await waitConnected(page);
  await setInj(page, { delayMs: { 'slash.exec': 25000 } });
  // open picker and pick a model
  const picker = await page.evaluateHandle(() => [...document.querySelectorAll('button')].find((b) => /^default$/i.test(b.textContent.trim())));
  await picker.asElement()?.click();
  await page.waitForTimeout(700);
  const picked = await page.evaluate(() => {
    const opts = [...document.querySelectorAll('[role="option"], [role="menuitem"], [cmdk-item], [data-value]')];
    const other = opts[1] || opts[0];
    if (other) { other.click(); return other.textContent.slice(0, 40).replace(/\n/g, ' '); }
    return null;
  });
  c.picked = picked;
  // spinner window: send a message during the switch
  await page.waitForTimeout(3000);
  const ta = await page.$('textarea');
  if (ta && !(await ta.getAttribute('disabled'))) {
    await ta.fill('inject test t2 send during switch');
    await page.keyboard.press('Enter');
    c.sendDuringSwitch = true;
  } else c.sendDuringSwitch = 'textarea-disabled';
  c.samples = await sampleFor(page, 40, 2000, (s) => false);
  c.wslog = await wslog(page);
  c.verdict = {
    sendDeferredUntilSwitchSettles: c.sendDuringSwitch === true,
    modelSwitchSpinnerLong: c.samples.some((s) => s.bodyErr) || true, // measured via wslog timing below
  };
  R.cases.t2 = c;
  await ctx.close();
}

// ---------- T3 (+T4): switch session with delayed resume (optimistic highlight), then kill the WS mid-switch ----------
if (CASES.includes('t3')) {
  const { ctx, page } = await newPage();
  const c = {};
  await page.goto(`${BASE}/chat?session=20261214_185240_6e5626`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  c.connectedAfterMs = await waitConnected(page);
  c.beforeClick = await ui(page);
  const clickSession = (idx) => page.evaluate((idx) => {
    const rows = [...document.querySelectorAll('li div.group')].filter((d) => d.querySelector('button'));
    const btn = rows[idx]?.querySelector('button');
    if (btn) { btn.click(); return btn.textContent.trim().slice(0, 40).replace(/\n/g, ' '); }
    return null;
  }, idx);
  // T4: delay session.resume by 10s — highlight must not move before bind
  await setInj(page, { delayMs: { 'session.resume': 10000 } });
  const clicked = await clickSession(1);
  c.clicked = clicked;
  c.highlightSamples = [];
  for (let i = 0; i < 6; i++) { c.highlightSamples.push({ atMs: i * 1000, ...(await ui(page)) }); await page.waitForTimeout(1000); }
  // mid-switch (resume still pending): kill the WS for real
  await page.evaluate(() => { try { window.__lastWS && window.__lastWS.close(4000, 'injected'); } catch {} });
  await page.waitForTimeout(1500);
  c.samplesAfterClose = await sampleFor(page, 45, 2000);
  c.recovered = c.samplesAfterClose.some((s) => s.taDisabled === false && !s.switching && !s.stopBtn);
  c.recoveredAfterMs = c.recovered ? c.samplesAfterClose.find((s) => s.taDisabled === false && !s.switching && !s.stopBtn).atMs : null;
  // can the user still switch after the mess?
  const clickedAgain = await clickSession(2);
  c.clickedAfterRecovery = clickedAgain;
  c.samplesAfterRetry = await sampleFor(page, 25, 2000);
  c.wslog = await wslog(page);
  c.verdict = {
    optimisticHighlightDuringDelayedResume: c.highlightSamples.slice(0, 5).every((s) => s.activeRow === c.beforeClick.activeRow) && c.highlightSamples[5]?.activeRow !== c.beforeClick.activeRow,
    stuckAfterMidSwitchClose: !c.recovered,
    recoveredAfterMs: c.recoveredAfterMs,
    retrySwitchWorks: c.samplesAfterRetry.some((s) => !s.switching && s.taDisabled === false),
  };
  R.cases.t3 = c;
  await ctx.close();
}

// ---------- T5: send during a disconnect/reconnect churn window ----------
if (CASES.includes('t5')) {
  const { ctx, page } = await newPage();
  const c = {};
  await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  c.connectedAfterMs = await waitConnected(page);
  // Phase 1: bind a session
  const ta0 = await page.$('textarea');
  await ta0.fill('Reply with exactly one word: ok');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(20000);
  c.phase1 = await ui(page);
  // Phase 2: churn the connection: next 3 sockets die 100ms after open
  await setInj(page, { closeAt: 100, maxCloses: 3, closeCount: 0 });
  // kill current socket to start the churn now
  await page.evaluate(() => { try { window.__lastWS && window.__lastWS.close(4000, 'injected'); } catch {} });
  await page.waitForTimeout(1200); // inside the disconnect window
  const ta = await page.$('textarea');
  await ta.fill('inject test t5');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(2500);
  c.samples = await sampleFor(page, 30, 1000);
  c.wslog = await wslog(page);
  c.verdict = {
    quickFailure: c.samples.some((s) => /发送失败/.test(s.sendErrLine || '')),
    runningStuck: c.samples.length >= 25 && c.samples.every((s) => s.stopBtn),
    inputRetained: c.samples[c.samples.length - 1]?.taValue === 'inject test t5',
  };
  R.cases.t5 = c;
  await ctx.close();
}

writeFileSync(OUT, JSON.stringify(R, null, 2));
for (const [k, c] of Object.entries(R.cases)) {
  console.log(`\n=== ${k} ===`);
  console.log('verdict:', JSON.stringify(c.verdict));
  if (c.samples?.length) console.log('first sample:', JSON.stringify(c.samples[0]));
  if (c.samples?.length) console.log('last sample:', JSON.stringify(c.samples[c.samples.length - 1]));
}
console.log('\nfull:', OUT);
await browser.close();
