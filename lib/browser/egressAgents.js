/**
 * lib/browser/egressAgents.js — the actual hop: an undici `ProxyAgent` per proxy
 * address, plus the fetch that is able to use it.
 *
 * Two things make this a module rather than one line in the handler.
 *
 * 1. Node's *global* fetch will not accept a dispatcher that comes from the
 *    installed `undici` package — it answers `fetch failed / invalid
 *    onRequestStart method`, because it only understands the copy of undici
 *    baked into Node. So a proxied request has to be issued with `undici.fetch`
 *    instead, and this file owns both halves of that pair.
 * 2. `ProxyAgent` owns a connection pool. Building one per request would open a
 *    new set of sockets for every image on a page, so they are cached by proxy
 *    address (LRU-capped, closed on eviction).
 *
 * `undici` is loaded lazily and dynamically: a deployment that runs without it
 * must still serve the rest of the browser, and the toolbar can then report
 * "this image has no proxy support" instead of failing each request separately.
 */

import net from 'node:net';

const MAX_AGENTS = 8;

/** proxy origin -> `{ agent, lastUsed } */
const agents = new Map();

let undiciPromise = null;
let undiciError = '';

async function loadUndici() {
  if (!undiciPromise) {
    undiciPromise = import('undici').catch((error) => {
      undiciPromise = null;
      undiciError = String(error?.code || error?.message || error);
      throw new EgressUnavailable(undiciError);
    });
  }
  return undiciPromise;
}

class EgressUnavailable extends Error {
  constructor(detail) {
    super(`egress_unavailable: ${detail}`);
    this.reason = 'egress_unavailable';
    this.detail = detail;
  }
}

function decodeCred(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    // A password containing a literal `%` (the commonest reason) is not an
    // encoding error to report — use the bytes the operator typed.
    return value;
  }
}

/** Split `http://user:pass@host:port` into what undici wants. */
function agentOptions(proxyUrl) {
  const url = new URL(proxyUrl);
  // Credentials are deliberately kept OUT of `uri`: undici echoes the proxy URI
  // in some connection errors, and this deployment puts those strings on the
  // page the browser renders. `token` is the non-deprecated half of `auth`.
  const uri = `${url.protocol}//${url.host}`;
  if (!url.username && !url.password) return { uri };
  const user = decodeCred(url.username);
  const pass = decodeCred(url.password);
  const token = Buffer.from(pass ? `${user}:${pass}` : `${user}:`).toString('base64');
  return { uri, token: `Basic ${token}` };
}

function getAgent(proxyUrl, ProxyAgent) {
  const key = proxyUrl;
  const hit = agents.get(key);
  if (hit) {
    hit.lastUsed = Date.now();
    return hit.agent;
  }
  const agent = new ProxyAgent(agentOptions(proxyUrl));
  agents.set(key, { agent, lastUsed: Date.now() });
  while (agents.size > MAX_AGENTS) {
    let oldestKey = null;
    let oldest = Infinity;
    for (const [candidate, entry] of agents) {
      if (entry.lastUsed < oldest) {
        oldest = entry.lastUsed;
        oldestKey = candidate;
      }
    }
    if (oldestKey === key || oldestKey === null) break;
    const evicted = agents.get(oldestKey);
    agents.delete(oldestKey);
    // Pools close asynchronously; an agent nobody uses any more failing to shut
    // down is not a reason to fail the request that replaced it.
    Promise.resolve(evicted && evicted.agent && evicted.agent.close()).catch(() => {});
  }
  return agent;
}

/**
 * `fetch` through a proxy address. Same init the direct path uses — the handler
 * keeps ownership of method, headers, body, redirect policy and timeout signal.
 *
 * @param {string} proxyUrl e.g. `http://127.0.0.1:7890`
 * @param {string} url absolute target
 * @param {Object} init fetch init
 * @returns {Promise<Response>}
 */
export async function proxiedFetch(proxyUrl, url, init) {
  const undici = await loadUndici();
  const agent = getAgent(proxyUrl, undici.ProxyAgent);
  return undici.fetch(url, { ...(init || {}), dispatcher: agent });
}

/**
 * Whether this process can proxy at all. `pending` becomes `ready` after the
 * first real request; nothing is imported just to answer a status call.
 * @returns {'unknown'|'ready'|'missing'}
 */
export function egressBackend() {
  if (undiciPromise) return 'ready';
  if (undiciError) return 'missing';
  return 'unknown';
}

export async function egressBackendStatus() {
  if (egressBackend() === 'unknown') {
    try {
      await loadUndici();
    } catch {
      /* reported below */
    }
  }
  return { backend: egressBackend(), detail: egressBackend() === 'missing' ? undiciError : '' };
}

/**
 * Is the proxy itself answering on its TCP port?
 *
 * This exists to settle one ambiguity. While an egress proxy is set, "we waited
 * and nothing came back" has two opposite causes: the proxy's port is dead (fix
 * the toolbar field) or the proxy is fine and the site behind it is slow (nothing
 * to fix here). From the fetch they look identical — both are our own timer
 * firing — so the cheapest thing that tells them apart is a bare TCP connect.
 *
 * A confirmed-live address is cached briefly: one page is dozens of requests and a
 * working proxy does not need to re-prove itself for every image. Failures are not
 * cached, so fixing the field takes effect on the next request.
 */
const aliveCache = new Map(); // "host:port" -> expiry (ms) of a confirmed live proxy
const ALIVE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;

/** `{host, port}` of the proxy's TCP endpoint, or null when it is not dialable. */
export function proxyTcpTarget(proxy) {
  try {
    const url = new URL(String(proxy));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;
    return {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    };
  } catch {
    return null;
  }
}

/**
 * @returns {Promise<{ok: boolean, code: string}>} `code` is for the log line.
 */
export function proxyReachable(
  proxy,
  { timeoutMs = PROBE_TIMEOUT_MS, ttlMs = ALIVE_TTL_MS, now = () => Date.now() } = {},
) {
  const target = proxyTcpTarget(proxy);
  if (!target) return Promise.resolve({ ok: false, code: 'BAD_PROXY' });
  const key = `${target.host}:${target.port}`;
  if ((aliveCache.get(key) || 0) > now()) return Promise.resolve({ ok: true, code: 'CACHED' });
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host: target.host, port: target.port });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (result.ok) aliveCache.set(key, now() + ttlMs);
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish({ ok: true, code: 'CONNECTED' }));
    socket.once('timeout', () => finish({ ok: false, code: 'CONNECT_TIMEOUT' }));
    socket.once('error', (error) => finish({ ok: false, code: String(error.code || error.message).slice(0, 40) }));
  });
}

export function _resetProbeCacheForTests() {
  aliveCache.clear();
}

export function _resetForTests() {
  aliveCache.clear();
  for (const entry of agents.values()) {
    Promise.resolve(entry.agent && entry.agent.close()).catch(() => {});
  }
  agents.clear();
  undiciPromise = null;
  undiciError = '';
}
