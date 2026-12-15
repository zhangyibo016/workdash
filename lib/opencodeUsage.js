/**
 * lib/opencodeUsage.js — OpenCode 会话 token 用量的只读读取器。
 *
 * 数据源是宿主机上的 opencode HTTP server（OPENCODE_SERVER_URL，basic auth）：
 *   GET /api/session?limit=&order=desc[&cursor=]  → { data: Session.Info[], cursor }
 *
 * Session.Info 里与本页相关：tokens{input,output,reasoning,cache{read,write}}、
 * cost（美元）、model{id,providerID,variant}、title、location.directory、time。
 * 凭据口径与会议流水线一致（见 lib/meetingPipeline/opencodeClient.js）：
 * 优先 OPENCODE_SERVER_PASSWORD，缺省时回落到 OPENCODE_SERVER_AUTH_FILE。
 *
 * 纯读、无副作用；每个请求都有超时上界，瞬断按指数退避重试。
 */

import { readFileSync } from 'node:fs';

import config from '@/lib/config';

const PAGE_LIMIT = 100;
// 至多 5000 个会话，防游标异常时无限翻页。
const MAX_PAGES = 50;
const TIMEOUT_MS = 12_000;
const MAX_ATTEMPTS = 3;
const RETRY_CODES = new Set([
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'TimeoutError',
  'AbortError',
]);

function baseUrl() {
  return String(config.opencodeServerUrl || '')
    .replace(/\/+$/, '')
    .replace(/\/api$/, '');
}

function authHeaders() {
  let password = config.opencodeServerPassword;
  let username = config.opencodeServerUsername || 'opencode';
  if (!password && process.env.OPENCODE_SERVER_AUTH_FILE) {
    const auth = JSON.parse(
      readFileSync(process.env.OPENCODE_SERVER_AUTH_FILE, 'utf8'),
    );
    if (typeof auth?.password !== 'string' || !auth.password) {
      throw new Error('opencode declared auth file has invalid credentials');
    }
    password = auth.password;
    username = auth.username || 'opencode';
  }
  const headers = { accept: 'application/json' };
  if (password) {
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }
  return headers;
}

/** 本机是否配置了 opencode 服务地址（没配就没什么可读的）。 */
export function opencodeUsageConfigured() {
  return Boolean(baseUrl());
}

async function getJson(path) {
  const url = `${baseUrl()}/api${path}`;
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        headers: authHeaders(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: 'no-store',
      });
      if (!res.ok) {
        // 不把上游错误正文回抛，它可能带 prompt/凭据。
        await res.text();
        const error = new Error(`opencode HTTP ${res.status}`);
        error.retryable = res.status === 429 || res.status >= 500;
        throw error;
      }
      return await res.json();
    } catch (error) {
      lastError = error;
      const code = error?.cause?.code || error?.code || error?.name;
      if (
        attempt >= MAX_ATTEMPTS ||
        !(error.retryable || RETRY_CODES.has(code))
      ) {
        break;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, 500 * 2 ** (attempt - 1)),
      );
    }
  }
  throw lastError;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function numOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Session.Info → 页面用的扁平结构（token 分项 + 合计）。 */
export function normalizeSession(row) {
  const cache = row?.tokens?.cache || {};
  const input = num(row?.tokens?.input);
  const output = num(row?.tokens?.output);
  const reasoning = num(row?.tokens?.reasoning);
  return {
    id: String(row?.id || ''),
    title: String(row?.title || ''),
    directory: String(row?.location?.directory || ''),
    projectID: String(row?.projectID || ''),
    agent: String(row?.agent || ''),
    outcome: String(row?.outcome || ''),
    model: row?.model
      ? {
          id: String(row.model.id || ''),
          providerID: String(row.model.providerID || ''),
          variant: String(row.model.variant || ''),
        }
      : null,
    cost: num(row?.cost),
    tokens: {
      input,
      output,
      reasoning,
      cacheRead: num(cache.read),
      cacheWrite: num(cache.write),
      // 计费口径的合计：缓存读写单独列，不并入。
      billable: input + output + reasoning,
    },
    created: numOrNull(row?.time?.created),
    updated: numOrNull(row?.time?.updated),
  };
}

/** 汇总一组会话的 token 分项与花费。 */
export function summarizeSessions(sessions) {
  const totals = {
    sessions: sessions.length,
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      billable: 0,
    },
  };
  for (const session of sessions) {
    totals.cost += session.cost;
    totals.tokens.input += session.tokens.input;
    totals.tokens.output += session.tokens.output;
    totals.tokens.reasoning += session.tokens.reasoning;
    totals.tokens.cacheRead += session.tokens.cacheRead;
    totals.tokens.cacheWrite += session.tokens.cacheWrite;
    totals.tokens.billable += session.tokens.billable;
  }
  return totals;
}

/**
 * 读取本机 OpenCode 的全部会话用量（最近活动在前）。
 * 未配置服务地址时抛 code='not_configured'。
 */
export async function fetchOpencodeUsage() {
  if (!baseUrl()) {
    throw Object.assign(new Error('未配置 OPENCODE_SERVER_URL'), {
      code: 'not_configured',
    });
  }

  const byId = new Map();
  let cursor = null;
  let truncated = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams({
      limit: String(PAGE_LIMIT),
      order: 'desc',
    });
    if (cursor) query.set('cursor', cursor);
    const payload = await getJson(`/session?${query}`);
    const rows = Array.isArray(payload?.data) ? payload.data : [];
    for (const row of rows) {
      if (row?.id) byId.set(row.id, row);
    }
    const next = payload?.cursor?.next || null;
    if (!next || rows.length === 0 || next === cursor) {
      truncated = Boolean(next) && page === MAX_PAGES - 1;
      break;
    }
    cursor = next;
  }

  const sessions = [...byId.values()]
    .map(normalizeSession)
    .sort((a, b) => (b.updated || 0) - (a.updated || 0));

  return {
    fetchedAt: new Date().toISOString(),
    truncated,
    sessions,
    totals: summarizeSessions(sessions),
  };
}
