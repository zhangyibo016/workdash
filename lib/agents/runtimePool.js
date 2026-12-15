/**
 * Module-level pool for Hermes agent runtimes, keyed by profile.
 *
 * Why a pool: the chat workspace unmounts on every sidebar navigation (Next.js
 * App Router has no keep-alive). Previously each mount built a fresh runtime
 * and the connection cleanup closed the WebSocket, so returning to /chat paid
 * the full bootstrap fetch + WS handshake + session-list roundtrips again —
 * the main source of the "switching home is laggy" jank.
 *
 * The pool hands back the SAME runtime instance per profile and refcounts
 * holders. When the last holder releases, the runtime is parked for
 * IDLE_DISCONNECT_MS before being disconnected, so quick back-and-forth
 * navigation keeps a warm socket (connect() returns immediately while open)
 * without leaking connections during long absences.
 *
 * Dev note: React StrictMode double-invokes render, so acquire may run more
 * often than release in dev; refs can drift upward there and the idle
 * disconnect may never fire. Production builds are unaffected.
 */

import { createHermesRuntime } from './hermesRuntime';

// How long a fully-released runtime stays connected before teardown. Long
// enough to cover sidebar detours, short enough to not hold idle sockets.
const IDLE_DISCONNECT_MS = 45_000;

const pool = new Map();

function keyOf(profile) {
  return profile || '';
}

/**
 * Acquire (or lazily create) the runtime for a profile. Cancels any pending
 * idle teardown and bumps the holder count.
 */
export function acquireHermesRuntime(profile = '') {
  const key = keyOf(profile);
  let entry = pool.get(key);
  if (!entry) {
    entry = {
      runtime: createHermesRuntime({ profile: key }),
      refs: 0,
      idleTimer: null,
    };
    pool.set(key, entry);
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  entry.refs += 1;
  return entry.runtime;
}

/**
 * Release a previously acquired runtime. When the last holder leaves, an idle
 * timer disconnects and evicts the runtime unless someone reacquires first.
 */
export function releaseHermesRuntime(runtime) {
  if (!runtime) return;
  for (const [key, entry] of pool.entries()) {
    if (entry.runtime !== runtime) continue;
    if (entry.refs > 0) entry.refs -= 1;
    if (entry.refs === 0 && entry.idleTimer == null) {
      entry.idleTimer = setTimeout(() => {
        entry.idleTimer = null;
        if (entry.refs === 0 && pool.get(key) === entry) {
          entry.runtime.disconnect();
          pool.delete(key);
        }
      }, IDLE_DISCONNECT_MS);
      // Never keep the process alive just for teardown.
      entry.idleTimer.unref?.();
    }
    return;
  }
}
