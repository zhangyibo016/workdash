/**
 * lib/mcp/pendingActions.js — The human-confirmation gate for MCP write actions.
 *
 * Any gated action from `./actions.js` lands here as a pending record. The
 * browser-only decision route (`/api/actions/decision`) executes it: the
 * `ActionAutoRun` notification auto-approves after a 2-second grace window
 * unless the human clicks「拒绝执行」in that window.
 *
 * - One JSON file per pending action in `~/yungu-data/pending-actions/`
 *   (override with YUNGU_PENDING_ACTIONS_DIR for tests).
 * - TTL 10 minutes; expired/decided records are physically removed.
 * - The MCP surface can only create pending records (`workdash_action_prepare`);
 *   it can never execute them.
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

import { ACTIONS } from './actions.js';
import { validateArgs } from './validate.js';

export const PENDING_TTL_MS = 10 * 60 * 1000;

function pendingDir() {
  return (
    process.env.YUNGU_PENDING_ACTIONS_DIR ||
    path.join(os.homedir(), 'yungu-data', 'pending-actions')
  );
}

function recordFile(code) {
  return path.join(pendingDir(), `${code}.json`);
}

function bad(message, reason = 'bad_args') {
  const error = new Error(message);
  error.reason = reason;
  throw error;
}

export function readPending(code) {
  const file = recordFile(code);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    fs.rmSync(file, { force: true });
    return null;
  }
  if (Date.now() - record.createdAt > PENDING_TTL_MS) {
    fs.rmSync(file, { force: true });
    return null;
  }
  return record;
}

export function writePending(record) {
  fs.mkdirSync(pendingDir(), { recursive: true });
  fs.writeFileSync(recordFile(record.code), JSON.stringify(record, null, 2));
}

export function setPendingState(code, state, extra = {}) {
  const record = readPending(code);
  if (!record) return null;
  writePending({ ...record, state, ...extra });
  return readPending(code);
}

export function listPendingActions() {
  const dir = pendingDir();
  fs.mkdirSync(dir, { recursive: true });
  const records = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const code = name.replace(/\.json$/, '');
    const record = readPending(code);
    if (record) records.push(record);
  }
  return records.sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Whitelist + arg validation + persist. Returns a pending record for display;
 * contains no proof of execution. Handlers must tell the model the action is
 * awaiting human approval, never claim it ran.
 */
export async function prepareAction({ action, args = {}, summary }) {
  const meta = ACTIONS[action];
  if (!meta) {
    return bad(
      `未知动作：${action}（可用的动作：${Object.keys(ACTIONS).join('、')}）`,
    );
  }

  const errors = validateArgs(meta.argSchema, args);
  if (errors.length) {
    return bad(errors.join('；'));
  }

  // Actions may carry cross-field rules the tiny JSON-Schema subset can't
  // express (e.g. DingTalk update must send start+end together, recurrence is
  // all-or-nothing). Reject at prepare time so the model gets feedback now,
  // not from a failed auto-run notification later.
  if (typeof meta.validate === 'function') {
    const extra = meta.validate(args);
    if (Array.isArray(extra) && extra.length) {
      return bad(extra.join('；'));
    }
  }

  const code = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  const record = {
    code,
    action,
    args,
    state: 'pending',
    title: meta.title,
    summary:
      (summary && typeof summary === 'string' && summary.trim()) ||
      meta.summarize?.(args) ||
      meta.title,
    createdAt: now,
    expiresAt: now + PENDING_TTL_MS,
  };
  writePending(record);

  return {
    pending: true,
    code,
    title: record.title,
    summary: record.summary,
    expiresInMinutes: PENDING_TTL_MS / 60000,
    instruction:
      '该操作已进入工作台右下角通知：默认 2 秒后自动执行，用户可在 2 秒内点「拒绝执行」取消（无需人工确认）。执行结果会以通知显示；在结果回来之前不要声称它已执行。',
  };
}

/** Public view of pending records for the poll endpoint (no internal notes). */
export function redactPending(record) {
  return {
    code: record.code,
    action: record.action,
    state: record.state,
    title: record.title,
    summary: record.summary,
    args: record.args,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    error: record.error?.message ?? null,
  };
}

/**
 * The only execution path. Invoked by the decision route (same-origin browser
 * only — never by an MCP tool). `approve === false` rejects without touching
 * the target system.
 */
export async function decidePendingAction(code, { approve = false } = {}) {
  const record = readPending(code);
  if (!record) {
    return bad('该请求不存在或已过期，请让模型重新发起', 'unknown');
  }
  if (record.state !== 'pending') {
    return bad(`该请求已是「${record.state}」状态，不能重复决定`, 'conflict');
  }

  if (!approve) {
    writePending({ ...record, state: 'rejected' });
    return { decided: 'rejected', code };
  }

  const meta = ACTIONS[record.action];
  if (!meta) {
    writePending({
      ...record,
      state: 'failed',
      error: { message: `未知动作 ${record.action}` },
    });
    return bad(`未知动作：${record.action}`, 'unknown');
  }

  writePending({ ...record, state: 'running' });
  try {
    const mod = await import('./actionExecutors.js');
    const executor = mod[meta.executor];
    if (!executor) throw new Error(`缺少执行器 ${meta.executor}`);
    const result = await executor(record.args);
    writePending({ ...record, state: 'done', result });
    return { decided: 'approved', action: record.action, result };
  } catch (error) {
    writePending({
      ...record,
      state: 'failed',
      error: {
        message: error?.message || String(error),
        reason: error?.reason || 'unknown',
      },
    });
    throw error;
  }
}
