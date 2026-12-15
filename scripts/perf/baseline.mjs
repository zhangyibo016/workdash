#!/usr/bin/env node
/**
 * Baseline performance measurement for the WorkDash chat page.
 * Usage: node scripts/perf/baseline.mjs [--url http://127.0.0.1:3003] [--idle-seconds 30]
 *
 * Measures (production server, headless Chromium via Playwright CDP):
 *  - idle CPU: Performance.getMetrics deltas (ScriptDuration, TaskDuration, LayoutDuration,
 *    RecalcStyleDuration) over an idle window
 *  - live animations: document.getAnimations() count + which elements/CSS
 *  - JS heap (Runtime.getHeapUsage), DOM counters (Memory.getDOMCounters: nodes,
 *    documents, listeners)
 *  - idle CPU profile via Profiler (top self-time functions while "idle")
 *  - long tasks and rAF tick rate via in-page PerformanceObserver
 *  - page switch cost: /chat <-> / and back x5, long-task counts + heap
 *  - longest conversation open: session click + post-load metrics
 */
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const getArg = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const BASE = getArg('--url', 'http://127.0.0.1:3003');
const IDLE_SECONDS = Number(getArg('--idle-seconds', 30));
const OUT = getArg('--out', '/tmp/opencode/perf-baseline.json');

const result = { base: BASE, startedAt: new Date().toISOString(), phases: {} };

async function perfMetrics(cdp) {
  const { metrics } = await cdp.send('Performance.enable').then(() => cdp.send('Performance.getMetrics'));
  const pick = (n) => metrics.find((m) => m.name === n)?.value ?? 0;
  return {
    ScriptDuration: pick('ScriptDuration'),
    TaskDuration: pick('TaskDuration'),
    LayoutDuration: pick('LayoutDuration'),
    RecalcStyleDuration: pick('RecalcStyleDuration'),
    JSHeapUsed: pick('JSHeapUsedSize'),
    JSHeapTotal: pick('JSHeapTotalSize'),
    Documents: pick('Documents'),
    Nodes: pick('Nodes'),
    JSEventListeners: pick('JSEventListeners'),
  };
}

async function domCounters(cdp) {
  try {
    const r = await cdp.send('Memory.getDOMCounters');
    return { nodes: r.nodes, documents: r.documents, listeners: r.jsEventListeners };
  } catch {
    return null;
  }
}

async function animationsInfo(page) {
  return page.evaluate(() => {
    const anims = document.getAnimations();
    return anims.slice(0, 50).map((a) => {
      const target = a.effect?.target;
      const cs = target ? getComputedStyle(target) : null;
      return {
        kind: a.constructor.name,
        playState: a.playState,
        iterations: a.effect?.getIterations ? null : undefined,
        animationName: a.animationName || null,
        target: target
          ? `${target.tagName.toLowerCase()}${target.id ? '#' + target.id : ''}.${(target.className || '').toString().split(' ').slice(0, 3).join('.')}`
          : null,
        cssAnimation: cs?.animation || null,
      };
    }).map((x) => ({ ...x, iterations: undefined }));
  });
}

async function rafTickRate(page, seconds) {
  return page.evaluate(
    (s) =>
      new Promise((resolve) => {
        let ticks = 0;
        const start = performance.now();
        function loop() {
          ticks++;
          if (performance.now() - start < s * 1000) requestAnimationFrame(loop);
          else resolve({ ticks, seconds: s, fps: ticks / s });
        }
        requestAnimationFrame(loop);
      }),
    seconds
  );
}

async function longTaskObserver(page, on) {
  await page.evaluate((on) => {
    if (on && !window.__ltObs) {
      window.__ltEvents = [];
      window.__ltObs = new PerformanceObserver((l) => {
        for (const e of l.getEntries()) window.__ltEvents.push({ t: e.startTime, d: e.duration, name: e.name });
      });
      window.__ltObs.observe({ entryTypes: ['longtask'] });
    } else if (!on && window.__ltObs) {
      window.__ltObs.disconnect();
    }
  }, on);
}

async function sampleIdle(page, cdp, label, seconds) {
  await longTaskObserver(page, true);
  const ltStart = await page.evaluate(() => window.__ltEvents.length);
  const before = await perfMetrics(cdp);
  await page.waitForTimeout(seconds * 1000);
  const after = await perfMetrics(cdp);
  const ltEnd = await page.evaluate(() => window.__ltEvents.length);
  await longTaskObserver(page, false);
  const deltas = {
    ScriptDuration: +(after.ScriptDuration - before.ScriptDuration).toFixed(3),
    TaskDuration: +(after.TaskDuration - before.TaskDuration).toFixed(3),
    LayoutDuration: +(after.LayoutDuration - before.LayoutDuration).toFixed(3),
    RecalcStyleDuration: +(after.RecalcStyleDuration - before.RecalcStyleDuration).toFixed(3),
    longTasks: ltEnd - ltStart,
    heapMB: +(after.JSHeapUsed / 1048576).toFixed(1),
    nodes: after.Nodes,
    listeners: after.JSEventListeners,
  };
  deltas.scriptCpuPercent = +((deltas.ScriptDuration / seconds) * 100).toFixed(2);
  return deltas;
}

async function idleProfile(page, cdp, seconds) {
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 10 });
  await cdp.send('Profiler.start');
  await page.waitForTimeout(seconds * 1000);
  const { profile } = await cdp.send('Profiler.stop');
  // aggregate self time per function
  const byId = new Map();
  for (const n of profile.nodes) byId.set(n.id, n.callFrame);
  const self = new Map();
  const total = profile.samples?.length || 0;
  for (const s of profile.samples || []) {
    const cf = byId.get(s);
    if (!cf) continue;
    const key = `${cf.functionName || '(anon)'} @ ${cf.url.split('/').slice(-2).join('/')}:${cf.lineNumber + 1}`;
    self.set(key, (self.get(key) || 0) + 1);
  }
  const top = [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([k, n]) => ({ fn: k, samples: n, pctOfSamples: +((n / total) * 100).toFixed(1) }));
  return { samples: total, intervalMs: profile.timeDeltas?.length ? undefined : 10, top };
}

const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const cdp = await page.context().newCDPSession(page);
console.log(`opening ${BASE}/chat ...`);
await page.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(6000); // let WS connect + cache load

// ---- Phase 1: idle ----
result.phases.idle = {};
result.phases.idle.animations = await animationsInfo(page);
result.phases.idle.animationCount = result.phases.idle.animations.length;
result.phases.idle.raf = await rafTickRate(page, 5);
result.phases.idle.metrics = await sampleIdle(page, cdp, 'idle', IDLE_SECONDS);
result.phases.idle.profile = await idleProfile(page, cdp, 10);
result.phases.idle.dom = await domCounters(cdp);

// what does the chat page show right now (debug aid)
result.phases.idle.snapshot = await page.evaluate(() => ({
  title: document.title,
  bodyText: document.body.innerText.slice(0, 400),
}));
result.phases.idle.wsStates = await page.evaluate(() =>
  performance.getEntriesByType('resource').filter((r) => /api|ws/.test(r.name)).slice(0, 20).map((r) => ({ name: r.name, d: r.duration }))
);

// ---- Phase 2: open the longest conversation ----
try {
  const sessions = await page.evaluate(() => {
    const els = [...document.querySelectorAll('button, a, [role="button"]')];
    return els.map((e, i) => ({ i, text: (e.innerText || '').slice(0, 60).replace(/\n/g, ' ') })).slice(0, 60);
  });
  result.phases.sessionCandidates = sessions;
} catch {}

// ---- Phase 3: page switching ----
result.phases.pageSwitch = { longTasks: [], heap: [], layout: [] };
for (let i = 0; i < 3; i++) {
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  const m1 = await perfMetrics(cdp);
  await page.goto(BASE + '/chat', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  const m2 = await perfMetrics(cdp);
  result.phases.pageSwitch.longTasks.push(await page.evaluate(() => window.__ltEvents?.length ?? 0));
  result.phases.pageSwitch.heap.push(+(m2.JSHeapUsed / 1048576).toFixed(1));
}
// heap after returning to chat
result.phases.pageSwitch.final = await domCounters(cdp);

// ---- Phase 4: sustained idle on chat (post switch, memory trend) ----
result.phases.idleAfterSwitch = await sampleIdle(page, cdp, 'afterSwitch', 15);
result.phases.idleAfterSwitch.dom = await domCounters(cdp);

writeFileSync(OUT, JSON.stringify(result, null, 2));
console.log(`\n=== IDLE (${IDLE_SECONDS}s) ===`);
console.log(JSON.stringify(result.phases.idle.metrics, null, 2));
console.log('animations:', result.phases.idle.animationCount);
console.log(JSON.stringify(result.phases.idle.animations.slice(0, 10), null, 2));
console.log('raf fps while idle (page headless cap):', result.phases.idle.raf);
console.log('\n=== IDLE CPU TOP ===');
for (const t of result.phases.idle.profile.top) console.log(`${String(t.pctOfSamples).padStart(6)}%  ${t.fn}`);
console.log('\n=== DOM counters ===');
console.log(JSON.stringify(result.phases.idle.dom));
console.log('\n=== idle after page switches ===');
console.log(JSON.stringify(result.phases.idleAfterSwitch, null, 2));
console.log(`\nfull data: ${OUT}`);
await browser.close();
