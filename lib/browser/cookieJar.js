/**
 * lib/browser/cookieJar.js — per-session cookie jar for the web browser proxy.
 *
 * Without cookies the browser page is a viewer, not a browser: every site asks
 * you to log in again on the next click and forms lose their session. So the
 * proxy keeps `Set-Cookie` values per host, in a jar addressed by a session id
 * the client generates.
 *
 * Deliberate limits, because this is a container that also holds real
 * credentials:
 *   - memory only, never written to disk or to the database;
 *   - capped size and TTL, so a long-lived container cannot accumulate an
 *     unbounded set of third-party session tokens;
 *   - keyed by (session, host) — a host never receives another host's cookies,
 *     including after a cross-host redirect.
 */

const DEFAULT_TTL_MS = 8 * 60 * 60 * 1000; // a work session, not a week
const MAX_SESSIONS = 32;
const MAX_COOKIES_PER_HOST = 64;

/** host -> name -> { value, expiresAt, secure } */
const jars = new Map();
/** least-recently-used order of session keys */
const touched = [];

function now() {
  return Date.now();
}

function bump(sessionId) {
  const at = touched.indexOf(sessionId);
  if (at !== -1) touched.splice(at, 1);
  touched.push(sessionId);
  while (touched.length > MAX_SESSIONS) {
    const evicted = touched.shift();
    jars.delete(evicted);
  }
}

function hostJar(sessionId, host) {
  let byHost = jars.get(sessionId);
  if (!byHost) {
    byHost = new Map();
    jars.set(sessionId, byHost);
  }
  let jar = byHost.get(host);
  if (!jar) {
    jar = new Map();
    byHost.set(host, jar);
  }
  return jar;
}

/**
 * Parse one `Set-Cookie` header into a storable record. Only the attributes we
 * actually honour: expiry, secure. Path/domain scoping is intentionally not
 * implemented — the jar is already keyed by host, and pretending to implement
 * the full RFC while getting `SameSite` wrong would be worse than not trying.
 */
export function parseSetCookie(header) {
  const text = String(header || '').trim();
  if (!text) return null;
  const parts = text.split(';');
  const [namePart, ...rest] = parts;
  const eq = namePart.indexOf('=');
  if (eq <= 0) return null;
  const name = namePart.slice(0, eq).trim();
  const value = namePart.slice(eq + 1).trim().replace(/^"|"$/g, '');
  if (!name) return null;

  let expiresAt = null;
  let maxAge = null;
  let secure = false;
  for (const attribute of rest) {
    const [key, ...tail] = attribute.split('=');
    const flag = key.trim().toLowerCase();
    const raw = tail.join('=').trim();
    if (flag === 'max-age') {
      const seconds = Number.parseInt(raw, 10);
      if (Number.isFinite(seconds)) maxAge = seconds;
    } else if (flag === 'expires') {
      const at = Date.parse(raw);
      if (!Number.isNaN(at)) expiresAt = at;
    } else if (flag === 'secure') {
      secure = true;
    }
  }
  let ttl = null;
  if (maxAge !== null) ttl = maxAge * 1000;
  else if (expiresAt !== null) ttl = expiresAt - now();
  return { name, value, secure, ttl };
}

/** Record a `Set-Cookie` header for a host. Expired values delete the cookie. */
export function store(sessionId, host, setCookieHeader, ttlCap = DEFAULT_TTL_MS) {
  if (!sessionId || !host) return;
  const parsed = parseSetCookie(setCookieHeader);
  if (!parsed) return;
  const jar = hostJar(sessionId, host);
  bump(sessionId);
  if (parsed.ttl !== null && parsed.ttl <= 0) {
    jar.delete(parsed.name);
    return;
  }
  const expiresAt = now() + Math.min(parsed.ttl ?? ttlCap, ttlCap);
  if (jar.size >= MAX_COOKIES_PER_HOST && !jar.has(parsed.name)) {
    // Drop the oldest entry rather than refusing the new one: sites rotate
    // csrf/session cookies on every visit and a full jar would freeze them.
    const oldest = jar.keys().next().value;
    jar.delete(oldest);
  }
  jar.set(parsed.name, { value: parsed.value, expiresAt, secure: parsed.secure });
}

/**
 * The `Cookie` header to send upstream for `host`, or '' when there is none.
 * Session-scoped: never persists across a container restart.
 */
export function headerFor(sessionId, host) {
  const byHost = jars.get(sessionId);
  if (!byHost) return '';
  const jar = byHost.get(host);
  if (!jar) return '';
  const at = now();
  const pairs = [];
  for (const [name, entry] of jar) {
    if (entry.expiresAt <= at) {
      jar.delete(name);
      continue;
    }
    pairs.push(`${name}=${entry.value}`);
  }
  bump(sessionId);
  return pairs.join('; ');
}

/** Drop everything for one browsing session (tab closed). */
export function drop(sessionId) {
  if (!sessionId) return;
  jars.delete(sessionId);
  const at = touched.indexOf(sessionId);
  if (at !== -1) touched.splice(at, 1);
}

export function cookieCount(sessionId) {
  const byHost = jars.get(sessionId);
  if (!byHost) return 0;
  let total = 0;
  for (const jar of byHost.values()) total += jar.size;
  return total;
}

/** Test hook: forget all state between cases. */
export function _resetForTests() {
  jars.clear();
  touched.length = 0;
}
