/**
 * lib/fetch/sources/dws.js — run the dws CLI for the capture sources.
 *
 * Two behaviours of `dws` force the awkward parsing here, both observed
 * against the real binary rather than assumed:
 *
 * 1. On partial failure it prints the result bundle AND a second JSON error
 *    document. `JSON.parse(stdout)` throws on the trailing document, so we
 *    decode only the first value and keep the rest as diagnostics.
 * 2. It exits non-zero when any artifact fails, yet the first document still
 *    holds the artifacts that succeeded. execFile reports that as an error with
 *    a populated stdout, so a non-zero exit is only fatal when no JSON came back.
 *
 * Output is always requested as `-f json`; `--yes` keeps an interactive
 * confirmation from hanging the request.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CaptureError } from '../errors.js';
import { captureLimits } from '../settings.js';

const execFileAsync = promisify(execFile);

const DWS_PATH = process.env.DWS_PATH || 'dws';

/**
 * Split CLI stdout into its first JSON value plus any trailing documents.
 * @param {string} stdout
 * @returns {{value: unknown, extra: string}}
 */
export function splitJsonDocuments(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return { value: null, extra: '' };

  const start = text.search(/[[{]/);
  if (start === -1) return { value: null, extra: text };

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) {
        const head = text.slice(start, i + 1);
        try {
          return { value: JSON.parse(head), extra: text.slice(i + 1).trim() };
        } catch {
          return { value: null, extra: text };
        }
      }
    }
  }
  return { value: null, extra: text };
}

/** Pull a human-readable reason out of a dws error document/stderr. */
/**
 * Does the upstream say it will take this again? Prefer its own flag: a rate
 * limit comes back as `retryable: true` with `server_error_code:
 * RATE_LIMIT_ERROR` (verified against the live CLI — the same command succeeds
 * ~20s later). The regex catches the plain-text variant, where the CLI gives up
 * mid-paging and prints "pagination stopped at page N: ... success=false"
 * without a JSON document.
 */
export function looksTransient(detail, errorDocument) {
  if (errorDocument?.retryable === true) return true;
  return /pagination stopped|success=false|rate|throttl|限流|too many/i.test(
    String(detail || ''),
  );
}

function failureParts(extra, stderr) {
  const { value } = splitJsonDocuments(extra);
  const message =
    value?.error?.message ||
    value?.error?.msg ||
    value?.errorMsg ||
    value?.message ||
    (Array.isArray(value?.error?.details?.failures)
      ? value.error.details.failures
          .map((f) => f.error)
          .filter(Boolean)
          .join('; ')
      : '');
  const detail = message || String(stderr || '').trim() || extra || '未知错误';
  return { first: detail.split('\n')[0].slice(0, 200), error: value?.error };
}

// Exported so the panel's error wording is covered by a test: a failure message
// the user can act on is part of the feature, not a log detail.
export function describeFailure(extra, stderr) {
  const { first, error } = failureParts(extra, stderr);
  // Naming the actual cause matters here: the CLI's own text ("business error:
  // success=false") reads like a bug in the request, when in practice it is a
  // rate limit that clears on its own. Narrowing the time window also helps, but
  // only because it means fewer paged calls.
  return looksTransient(first, error)
    ? `${first}｜多半是钉钉接口限流：稍等十几秒重试；本机若同时在跑 dingtalk-bridge/backfill，它们共用同一个账号配额，把时间窗改小更容易成功`
    : first;
}

/**
 * Invoke dws and return the first JSON document.
 * @param {string[]} args - Subcommand + flags, without the output format flag.
 * @param {{timeoutMs?: number, maxBufferBytes?: number}} [options] - Per-call
 * overrides; omit to use the capture settings.
 * @returns {Promise<any>}
 */
// One bounded retry, spaced by this. A rate limit from the DingTalk side clears
// on its own (verified against the live CLI: the identical command failed with
// RATE_LIMIT_ERROR and succeeded 20s later), so a short pause turns a failed
// cycle into a note. 10s rather than 1.5s because that is the order of magnitude
// the upstream actually needs, and these sources are already marked slow. A
// timeout is never retried (thrown inside invokeOnce below), so a genuinely hung
// call cannot double the wait the panel is sitting in.
const RETRY_DELAY_MS = 10_000;

export async function runDws(args, { timeoutMs, maxBufferBytes } = {}) {
  // Budgets come from the capture settings (env is only the default) so one
  // panel edit reaches every dws source at once.
  const limits = await captureLimits();
  const timeout = timeoutMs ?? limits.dwsTimeoutMs;
  const maxBuffer = maxBufferBytes ?? limits.dwsMaxBufferBytes;

  const invokeOnce = async () => {
    try {
      const { stdout, stderr } = await execFileAsync(
        DWS_PATH,
        [...args, '-f', 'json', '--yes'],
        {
          timeout,
          maxBuffer,
          env: { ...process.env, HOME: process.env.HOME || '/root' },
        },
      );
      return { stdout, stderr, launchError: null };
    } catch (error) {
      if (error?.killed) {
        throw new CaptureError(
          `dws 执行超时（${Math.round(timeout / 1000)}s）`,
          { status: 504 },
        );
      }
      return {
        stdout: error?.stdout || '',
        stderr: error?.stderr || error?.message || '',
        launchError: error,
      };
    }
  };

  const classify = ({ stdout, stderr, launchError }) => {
    const { value, extra } = splitJsonDocuments(stdout);
    const failed = (label, text) => {
      const { first, error } = failureParts(text, stderr);
      return { kind: 'failed', label, detail: first, error, doc: text, stderr };
    };

    if (value === null) {
      // A missing binary or an empty stdout has no document to rescue.
      if (launchError?.code === 'ENOENT') {
        return { kind: 'missing-binary' };
      }
      return failed('调用失败', extra || String(stdout));
    }

    if (value?.error) {
      return failed('返回错误', stdout);
    }

    // Non-fatal: some artifacts failed but the bundle still carries the rest.
    if (launchError && value.complete !== false) {
      return failed('调用失败', extra);
    }

    return { kind: 'ok', value };
  };

  let outcome = classify(await invokeOnce());
  if (
    outcome.kind === 'failed' &&
    looksTransient(outcome.detail, outcome.error)
  ) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    outcome = classify(await invokeOnce());
  }

  if (outcome.kind === 'ok') return outcome.value;

  if (outcome.kind === 'missing-binary') {
    throw new CaptureError(`找不到 dws CLI（DWS_PATH=${DWS_PATH}）`, {
      status: 500,
    });
  }

  throw new CaptureError(
    `dws ${args[0]} ${args[1] || ''} ${outcome.label}：${describeFailure(outcome.doc, outcome.stderr)}`,
    { status: 502 },
  );
}

/**
 * Pick the first present key from a list of candidates (dws field names drift
 * between endpoints).
 * @param {object} source
 * @param {string[]} keys
 */
export function firstValue(source, keys) {
  for (const key of keys) {
    const value = source?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}
