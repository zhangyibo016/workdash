/**
 * lib/browser/egressStore.js — "this tab strip dials out through *that* proxy".
 *
 * The missing piece on a deployment like this one is not the page, it is the
 * route to it: the container cannot reach `p1-juejin.byteimg.com` (a connect
 * timeout, after 15 s), while a proxy already running on the host can. Node's
 * fetch ignores `HTTP_PROXY`-style variables, and an operator should not have to
 * rebuild an image to change an address, so the /browser toolbar sets one per
 * browsing session. Every request that carries that session id — document,
 * image, XHR, video segment — then leaves through it.
 *
 * What this is deliberately *not*: a general "the caller decides where we
 * connect" knob.
 *   - it only ever adds a hop. The target checks in urlPolicy still run per
 *     redirect hop, so setting a proxy does not unlock private space —
 *     `BROWSER_PROXY_ALLOW_PRIVATE` still decides that, and a proxy address is
 *     itself checked (it must be a literal http(s) origin);
 *   - memory only, keyed by the (unguessable, per-dashboard-tab) session id,
 *     LRU-capped, gone when the process restarts;
 *   - `BROWSER_PROXY_USER_EGRESS=false` refuses client-set addresses, and
 *     `BROWSER_PROXY_UPSTREAM_URL` pins one that the client cannot override.
 */

const MAX_SESSIONS = 32;
const MAX_LENGTH = 512;

/** session id -> `{ proxy, updatedAt }` */
const store = new Map();
/** least-recently-used order of session keys */
const touched = [];

function bump(sessionId) {
  const at = touched.indexOf(sessionId);
  if (at !== -1) touched.splice(at, 1);
  touched.push(sessionId);
  while (touched.length > MAX_SESSIONS) {
    const oldest = touched.shift();
    if (oldest !== sessionId) store.delete(oldest);
  }
}

/**
 * Normalise a user-typed proxy address into the origin undici needs.
 *
 * Only `http:` and `https:` are accepted because that is what an HTTP CONNECT
 * proxy speaks; `socks5://` would need a different agent and silently ignoring
 * it is worse than saying so. Credentials are allowed (a proxy behind basic auth
 * is common) but must never be echoed back — see `redact`.
 *
 * @returns {{ok: true, proxy: string} | {ok: false, reason: string}}
 */
export function validateProxyUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return { ok: false, reason: 'proxy_empty' };
  if (value.length > MAX_LENGTH) return { ok: false, reason: 'proxy_too_long' };
  // `host:port` is how people write it in a terminal; the field is a proxy
  // address, so fill in the only protocol it could mean rather than refusing.
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value) ? value : `http://${value}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, reason: 'proxy_unparsable' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'proxy_scheme' };
  }
  if (!url.hostname) return { ok: false, reason: 'proxy_host' };
  if (url.username || url.password) {
    // Percent-encoded in `URL`, so re-serialising keeps them intact.
    const auth = `${url.username}:${url.password}`;
    return { ok: true, proxy: `${url.protocol}//${auth}@${url.host}` };
  }
  return { ok: true, proxy: `${url.protocol}//${url.host}` };
}

/**
 * Set (or clear, with an empty value) the egress proxy for one browsing session.
 * @returns {{ok: true, proxy: string|null} | {ok: false, reason: string}}
 */
export function setEgress(sessionId, raw) {
  const key = String(sessionId ?? '').trim();
  if (!key) return { ok: false, reason: 'no_session' };
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    store.delete(key);
    const at = touched.indexOf(key);
    if (at !== -1) touched.splice(at, 1);
    return { ok: true, proxy: null };
  }
  const parsed = validateProxyUrl(raw);
  if (!parsed.ok) return parsed;
  store.set(key, { proxy: parsed.proxy, updatedAt: Date.now() });
  bump(key);
  return { ok: true, proxy: parsed.proxy };
}

/** The proxy a session dials through, or null when it dials directly. */
export function egressFor(sessionId) {
  const key = String(sessionId ?? '').trim();
  if (!key) return null;
  const hit = store.get(key);
  if (!hit) return null;
  bump(key);
  return hit.proxy;
}

export function clearEgress(sessionId) {
  return setEgress(sessionId, '');
}

/**
 * A form that is safe to show and to log: the address, with any credentials
 * replaced. The proxy password is the operator's, and it has no business being
 * in a localStorage mirror or in `docker logs`.
 */
export function redact(proxy) {
  const value = String(proxy ?? '');
  if (!value) return '';
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return value;
    const secret = url.password ? ':***' : '';
    const user = url.username ? `***${secret}` : '***';
    return `${url.protocol}//${user}@${url.host}`;
  } catch {
    return value.replace(/\/\/[^@/]+@/, '//***@');
  }
}

/** How many sessions currently hold an egress setting (for tests/diagnostics). */
export function egressSessionCount() {
  return store.size;
}

export function _resetForTests() {
  store.clear();
  touched.length = 0;
}
