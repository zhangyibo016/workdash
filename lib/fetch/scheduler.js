/**
 * lib/fetch/scheduler.js — 自动抓取, the recurring half of the capture console.
 *
 * Same shape as lib/autoArchiver.js and lib/caldav/sync.js: one module-level
 * timer, idempotent start/stop, kicked once per process from instrumentation.js.
 * What it runs is read from the capture settings every tick, so the Files panel
 * is the only place this feature is configured: the master switch, the interval,
 * and per source whether it participates. Changing the interval takes effect on
 * the next tick instead of needing a restart — which is why this ticks every
 * minute and compares against the stored `lastRunAt` rather than calling
 * setInterval(intervalMinutes).
 *
 * Runs are sequential on purpose. 钉钉/邮件/听记 each shell out to `dws` and the
 * cloud-campus source may re-run the collector; overlapping them would stack
 * tens-of-seconds CLI calls against the same account.
 */

import { listSources } from './index.js';
import { captureToVault } from './store.js';
import {
  AUTO_INTERVAL_DEFAULT_MINUTES,
  loadSettings,
  recordAutoRun,
} from './settings.js';

// Keep clear of the boot-time indexer (startIndexer) and the hook's own first run.
const FIRST_TICK_DELAY_MS = 45_000;
const TICK_MS = 60_000;
// Pause between the sources of one cycle. They all call `dws` as the same
// account, which is rate limited in bulk; see the loop in tick().
const SOURCE_GAP_MS = 5_000;

let intervalId = null;

/**
 * Arming state has to survive the bundle split: Next loads `instrumentation.js`
 * as its own graph, separate from the server chunk that serves a route, so a
 * module-level `let` would be a different variable in each — the console then
 * reports "not scheduled" while the scheduler is in fact running (verified
 * against a production build). lib/db.js uses the same globalThis trick for the
 * Prisma singleton for the same reason. Also makes double-arming impossible if a
 * second copy of the module ever calls start().
 */
const globalForScheduler = globalThis;
function schedulerFlags() {
  if (!globalForScheduler.__captureScheduler) {
    globalForScheduler.__captureScheduler = { armed: false, busy: false };
  }
  return globalForScheduler.__captureScheduler;
}

/**
 * Sources the timer may run unattended: declared `auto`, switched on, ticked for
 * 自动抓取, and — the part that would otherwise fail every single cycle — every
 * required field already has a saved value. 网页 is never a candidate: a URL only
 * exists once someone pastes one.
 */
export function autoCandidates(sources, settings) {
  return sources.filter((source) => {
    if (!source.auto) return false;
    const entry = settings.sources?.[source.id];
    if (!entry || entry.enabled === false || entry.autoEnabled !== true) {
      return false;
    }
    const params = entry.params || {};
    return (source.fields || [])
      .filter((field) => field.required)
      .every((field) => String(params[field.name] ?? '').trim() !== '');
  });
}

/**
 * Is a cycle due? The timer ticks every minute and asks this, so an interval
 * change in the panel takes effect without a restart. A fresh process with no
 * stored `lastRunAt` is always due (after the boot delay), which is also what
 * keeps a restart from stampeding the CLI sources: the stamp survives it.
 */
export function isDue(settings, nowMs = Date.now()) {
  const auto = settings?.autoCapture;
  if (!auto?.enabled) return false;
  const intervalMs =
    Math.max(1, Number(auto.intervalMinutes) || AUTO_INTERVAL_DEFAULT_MINUTES) *
    60_000;
  if (!auto.lastRunAt) return true;
  const sinceLast = nowMs - new Date(auto.lastRunAt).getTime();
  if (!Number.isFinite(sinceLast)) return true;
  return sinceLast >= intervalMs;
}

/**
 * One tick: is the switch on, is the interval up, what should run.
 */
async function tick() {
  const flags = schedulerFlags();
  if (flags.busy) return;

  let settings;
  try {
    settings = await loadSettings();
  } catch (error) {
    console.error('[auto-capture] Settings unreadable:', error.message);
    return;
  }

  if (!isDue(settings)) return;

  const candidates = autoCandidates(listSources(), settings);
  // Nothing ticked for 自动抓取: do NOT stamp lastRunAt, or enabling a source
  // would have to wait out an interval it never actually ran.
  if (!candidates.length) return;

  flags.busy = true;
  const startedAt = new Date();
  const lines = [];
  try {
    for (const [index, source] of candidates.entries()) {
      // The 钉钉/邮件/听记 sources all hit the same account, and that account is
      // rate limited as a unit (verified live: a burst of paged calls starts
      // returning RATE_LIMIT_ERROR). Spacing them keeps one cycle's own sources
      // from tripping each other.
      if (index > 0) {
        await new Promise((resolve) => setTimeout(resolve, SOURCE_GAP_MS));
      }
      try {
        // 自动 tells a source it may skip what has not changed since last time;
        // a hand click in the console re-runs everything it is pointed at.
        const receipt = await captureToVault({ source: source.id, auto: true });
        // 钉钉 makes a page per conversation, so the run summary counts them
        // instead of naming one file as if the whole run were a single note.
        lines.push(
          receipt.count > 1
            ? `${source.label}：${receipt.count} 条笔记（最新 ${receipt.path}）`
            : `${source.label}：${receipt.path}`,
        );
      } catch (error) {
        // One source failing must not cancel the rest of the cycle, and the
        // message has to reach the panel because nobody is watching this run.
        // A source may also report a quiet cycle (云谷: nothing changed), which is
        // an outcome rather than a failure and must not read like one forever.
        lines.push(
          error?.noop
            ? `${source.label}：${error.message}`
            : `${source.label}：失败（${error?.message || error}）`,
        );
        if (!(error instanceof Error)) {
          console.error('[auto-capture] Non-error thrown:', error);
        }
      }
    }

    const summary = lines.join('｜').slice(0, 400);
    await recordAutoRun({ at: startedAt, summary });
    console.log(`[auto-capture] ${summary}`);
  } catch (error) {
    console.error('[auto-capture] Cycle failed:', error.message);
  } finally {
    flags.busy = false;
  }
}

/**
 * Start the recurring capture timer. Idempotent across bundle copies.
 */
export function startCaptureScheduler() {
  const flags = schedulerFlags();
  if (flags.armed) return;
  flags.armed = true;
  console.log('[auto-capture] Starting capture scheduler');
  const first = setTimeout(() => {
    tick();
  }, FIRST_TICK_DELAY_MS);
  first.unref?.();
  intervalId = setInterval(tick, TICK_MS);
  intervalId.unref?.();
}

/**
 * Stop the recurring capture timer. Idempotent.
 */
export function stopCaptureScheduler() {
  const flags = schedulerFlags();
  if (!flags.armed && !intervalId) return;
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
  flags.armed = false;
  console.log('[auto-capture] Stopped capture scheduler');
}

/**
 * What the console shows next to the switch: is the timer even armed in this
 * process, and is a cycle in flight. A panel that says "每 60 分钟" while no
 * timer exists would be a lie, so this is reported rather than assumed.
 */
export function schedulerStatus() {
  const flags = schedulerFlags();
  return { armed: flags.armed, busy: flags.busy, tickMs: TICK_MS };
}
