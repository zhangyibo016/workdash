import { execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

// `--once` runs a full cycle: profile, tasks, messages and the timetable. It is
// the exact code the scheduled daemon runs, so an automatic run can never drift
// from a manual one.
//
// The standalone server runs with cwd = .next/standalone, where `services/` is
// only a partial trace copy of collector.mjs (its scheduleDays.mjs sibling is
// missing). Resolve the real source tree instead so any run is byte-for-byte the
// daemon's code. Try the env override, then cwd (next dev / `node .`), then the
// repo root two levels above the standalone dir, and only accept a dir that has
// both files.
function resolveBridgeDir() {
  const candidates = [
    process.env.YUNGU_REPO_ROOT &&
      path.join(process.env.YUNGU_REPO_ROOT, 'services', 'yungu-bridge'),
    path.join(process.cwd(), 'services', 'yungu-bridge'),
    path.join(process.cwd(), '..', '..', 'services', 'yungu-bridge'),
  ].filter(Boolean);

  return (
    candidates.find(
      (dir) =>
        fs.existsSync(path.join(dir, 'collector.mjs')) &&
        fs.existsSync(path.join(dir, 'scheduleDays.mjs')),
    ) || null
  );
}

// A full cycle is normally a few seconds; this is only a safety net so a hung
// upstream cannot pin a run open forever.
const TIMEOUT_MS = 180000;

// One collector run at a time, shared across every caller (manual refresh,
// post-submit rerun). Module scope persists for the life of the server process,
// so overlapping triggers cannot start two concurrent collectors.
let running = false;

export function isRunning() {
  return running;
}

export function collectorAvailable() {
  return resolveBridgeDir() !== null;
}

export function runCollectorOnce() {
  const bridgeDir = resolveBridgeDir();
  if (!bridgeDir) {
    return Promise.resolve({
      ok: false,
      error: 'collector_missing',
      message: '找不到采集器脚本（services/yungu-bridge/collector.mjs）',
    });
  }
  if (running) {
    return Promise.resolve({ ok: false, error: 'busy', message: '采集正在进行中，请稍候' });
  }

  running = true;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(bridgeDir, 'collector.mjs'), '--once'],
      { timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        running = false;
        const tail = String(stdout || '')
          .trim()
          .split('\n')
          .slice(-6)
          .join('\n');
        if (error) {
          resolve({
            ok: false,
            error: 'collector_failed',
            message: error.killed ? '采集超时' : '采集器运行失败',
            detail: (stderr || error.message || '').trim().slice(0, 2000),
            tail,
          });
        } else {
          resolve({ ok: true, tail });
        }
      },
    );
  });
}

// Kick a collector run without making the caller wait for it — used after a
// successful submit so the snapshot flips to 已交 a few seconds later without
// delaying the response. The result is only logged; a failed background rerun
// must never surface as a submit failure (the submit itself already succeeded).
export function triggerCollectorRun(label) {
  runCollectorOnce()
    .then((res) => {
      if (res.ok) console.log(`[yungu] ${label} 后自动采集完成`);
      else console.warn(`[yungu] ${label} 后自动采集跳过/失败: ${res.error} ${res.message || ''}`);
    })
    .catch((e) => console.warn(`[yungu] ${label} 后自动采集异常:`, e?.message || e));
}
