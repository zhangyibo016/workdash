/**
 * lib/browser/egressClient.js — the toolbar's side of /api/browser/egress.
 *
 * Two calls, both non-throwing: whether the proxy hop is configured is a detail
 * of the toolbar, and nothing about browsing should break because this endpoint
 * answered slowly or the dashboard was mid-restart. `fetchImpl` is the seam the
 * tests pass a stub through.
 */

const ENDPOINT = '/api/browser/egress';

async function call(fetchImpl, init, fallback) {
  try {
    const res = await fetchImpl(ENDPOINT, init);
    const body = await res.json();
    if (!body || typeof body !== 'object') return { ok: false, error: 'bad_json' };
    return { ...body, ok: Boolean(body.ok), status: res.status };
  } catch (error) {
    return { ok: false, error: String(error?.message || fallback) };
  }
}

/**
 * What this browsing session currently dials through.
 * @returns {Promise<{ok:boolean, proxy?:string|null, pinned?:string|null,
 *   userAllowed?:boolean, backend?:string, error?:string}>}
 */
export function readEgressStatus(session, fetchImpl = (...args) => fetch(...args)) {
  if (!session) return Promise.resolve({ ok: false, error: 'no_session' });
  return call(
    fetchImpl,
    { method: 'GET', headers: { 'x-browser-session': session }, cache: 'no-store' },
    'egress status request failed',
  );
}

/**
 * Set (or clear, with `''`) the egress proxy for this session.
 * @returns {Promise<{ok:boolean, proxy?:string|null, error?:string, message?:string}>}
 */
export function pushEgress(session, proxy, fetchImpl = (...args) => fetch(...args)) {
  if (!session) return Promise.resolve({ ok: false, error: 'no_session' });
  return call(
    fetchImpl,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session, proxy: String(proxy ?? '') }),
      cache: 'no-store',
    },
    'egress request failed',
  );
}
