/**
 * services/dingtalk-bridge/shared/dwsClient.js — the one way every dingtalk
 * bridge service shells out to the `dws` CLI.
 *
 * Every service used to carry its own spawnSync wrapper (collector, backfill,
 * enrich each had slightly different timeouts and buffer sizes). This module
 * is the single implementation: JSON-or-null semantics, spawn timeout, and
 * the process.env.HOME contract (the dws login state lives under the mounted
 * ~/.dws of the service user).
 */

import { spawnSync } from 'child_process';

const DWS_PATH = process.env.DWS_PATH || 'dws';

/**
 * Run `dws <args>` and parse stdout as JSON.
 * @param {string[]} args
 * @param {{timeout?: number, maxBuffer?: number, label?: string}} [opts]
 * @returns {object|null} parsed JSON, or null on any failure (already logged).
 */
export function dwsJson(args, opts = {}) {
  const timeout = opts.timeout ?? 120_000;
  const maxBuffer = opts.maxBuffer ?? 20 * 1024 * 1024;
  const label = opts.label ?? 'dws';
  const result = spawnSync(DWS_PATH, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`[${label}] dws error: ${result.stderr}`);
    return null;
  }
  try {
    return JSON.parse(result.stdout);
  } catch (e) {
    console.error(`[${label}] Parse error: ${e.message}`);
    return null;
  }
}

export { DWS_PATH };
