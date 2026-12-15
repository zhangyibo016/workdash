/**
 * app/api/browser/egress/route.js — the toolbar's "dial out through this proxy".
 *
 * Why this is a separate endpoint instead of a request header: the proxy address
 * has to apply to every request of a tab strip, and the vast majority of them are
 * made by the *page* — images, XHR, video segments. A browser will not attach a
 * custom header to those, so a per-request header would proxy the document and
 * send every subresource direct. The session id is already in the URL for exactly
 * that reason (see lib/browser/proxyPath.js), so the setting hangs on it instead.
 *
 * Who may set it:
 *   - same-origin callers only (`Origin` / `Sec-Fetch-Site` are checked, so a page
 *     on another site cannot push an address at a dashboard it cannot see);
 *   - only for a session id it already has, which is random per dashboard tab and
 *     unguessable;
 *   - never when `BROWSER_PROXY_USER_EGRESS=false`, and never over
 *     `BROWSER_PROXY_UPSTREAM_URL`, which pins the address for the whole deploy.
 * What it can and cannot do: it adds a hop. Host allow/deny lists and the
 * per-redirect-hop checks still run on the *target*, so a proxy does not widen
 * what this container may reach — it only changes which route the traffic takes.
 * The proxy address itself is put through the allow/deny lists too: an allowlisted
 * deployment means "this container may only talk to these hosts", and an unchecked
 * proxy field would be an escape hatch out of that. (The private-address rule is
 * not applied to the address, because a legitimate proxy usually sits on the same
 * network — `host.docker.internal` — while the targets stay private-checked.)
 */

import { egressBackendStatus } from '@/lib/browser/egressAgents';
import { egressFor, redact, setEgress, validateProxyUrl } from '@/lib/browser/egressStore';
import { checkTarget, policyFromEnv } from '@/lib/browser/urlPolicy';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const SESSION_RE = /^[A-Za-z0-9_-]{1,40}$/;

function json(body, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
  });
}

function sessionOf(request, searchParams) {
  const value = String(
    searchParams.get('session') || request.headers.get('x-browser-session') || '',
  );
  return SESSION_RE.test(value) ? value : '';
}

/**
 * Browser-enforced same-origin, compared against the **Host header** rather than
 * `new URL(request.url).origin`.
 *
 * In the standalone container `request.url` is assembled from the bind address and
 * internal port (`0.0.0.0:3001` behind a `3003->3001` mapping), so a same-origin
 * POST from the dashboard's own page does not look same-origin there — which is
 * precisely how this feature failed its first live test: every click of 应用 came
 * back `403 bad_origin`. `Host` is what the browser believes it is talking to and
 * `Origin` is what the browser says it is coming from, so those are the pair that
 * has to agree. Behind a reverse proxy nothing else carries the public origin, so
 * it has to forward `X-Forwarded-Host` (nginx's default `Host` is the upstream
 * name, which then reads as cross-origin and the toolbar reports `bad_origin`).
 */
export function callerRefusal({ origin, host, forwardedHost, selfHost, site }) {
  // Any shape the server itself is reachable under counts, but only when the
  // browser named it: a hand-written curl can set `Host` and `Origin` together, so
  // this guard is about what a browser is able to send, not about authenticating
  // scripts. The unguessable session id in the URL is what actually limits damage.
  const shapes = new Set(
    [forwardedHost, host, selfHost]
      .map((value) => String(value || '').split(',')[0].trim())
      .filter(Boolean),
  );
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      return 'bad_origin';
    }
    if (shapes.size === 0 || !shapes.has(originHost)) return 'bad_origin';
  }
  // `Sec-Fetch-Site` is the belt to that brace: a forged request from another site
  // says `cross-site` even when it omits `Origin`, and an embedded proxied page
  // (which runs on this origin) says `same-origin`.
  if (site && !['same-origin', 'none'].includes(site)) return 'cross_site';
  return '';
}

function refusedOrigin(request) {
  let selfHost = '';
  try {
    selfHost = new URL(request.url).host;
  } catch {
    selfHost = '';
  }
  return callerRefusal({
    origin: request.headers.get('origin'),
    host: request.headers.get('host'),
    forwardedHost: request.headers.get('x-forwarded-host'),
    selfHost,
    site: request.headers.get('sec-fetch-site'),
  });
}

export async function GET(request) {
  const url = new URL(request.url);
  const session = sessionOf(request, url.searchParams);
  const policy = policyFromEnv();
  const pinned = validateProxyUrl(policy.egressPin || '');
  const active = policy.egressPin && pinned.ok ? pinned.proxy : session ? egressFor(session) : null;
  const { backend, detail } = await egressBackendStatus();
  return json({
    ok: true,
    // Credentials are never echoed back: the toolbar keeps what the operator typed
    // in its own state, and this reply is readable by any proxied page that happens
    // to run in compatible mode.
    proxy: active ? redact(active) : null,
    pinned: pinned.ok ? redact(pinned.proxy) : null,
    userAllowed: policy.allowUserEgress !== false,
    backend,
    backend_detail: detail || undefined,
  });
}

async function readBody(request) {
  try {
    const raw = await request.text();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

async function apply(request, value) {
  const refusal = refusedOrigin(request);
  if (refusal) return json({ ok: false, error: refusal }, 403);

  const url = new URL(request.url);
  const session = sessionOf(request, url.searchParams) || String((value && value.session) || '');
  if (!SESSION_RE.test(session)) {
    return json({ ok: false, error: 'bad_session', message: '需要 1-40 位的浏览会话 id' }, 400);
  }

  const policy = policyFromEnv();
  if (policy.allowUserEgress === false) {
    return json(
      { ok: false, error: 'user_egress_disabled', message: 'BROWSER_PROXY_USER_EGRESS=false' },
      403,
    );
  }
  if (policy.egressPin) {
    const pinned = validateProxyUrl(policy.egressPin);
    if (pinned.ok) {
      // Silently accepting a field that does nothing is the worst outcome: the
      // toolbar would look configured while the traffic goes elsewhere.
      return json(
        {
          ok: false,
          error: 'egress_pinned',
          message: '这个部署用 BROWSER_PROXY_UPSTREAM_URL 固定了出口代理，工具栏里的地址不生效',
          proxy: redact(pinned.proxy),
        },
        409,
      );
    }
  }

  const candidate = validateProxyUrl(value && value.proxy);
  if (candidate.ok) {
    // 清单讲的是主机，所以比的是 scheme + host:port：代理的账号密码不是访问对象
    //（`checkTarget` 见到带凭据的地址还会直接算 bad_url）。
    const gate = new URL(candidate.proxy);
    const verdict = checkTarget(`${gate.protocol}//${gate.host}`, {
      ...policy,
      allowPrivate: true,
    });
    if (!verdict.ok) {
      return json(
        {
          ok: false,
          error: verdict.reason,
          message: `这个代理地址不在允许的范围内（${verdict.reason}）`,
        },
        403,
      );
    }
  }

  const result = setEgress(session, value && value.proxy);
  if (!result.ok) {
    return json({ ok: false, error: result.reason, message: proxyReasonText(result.reason) }, 400);
  }
  return json({ ok: true, proxy: result.proxy ? redact(result.proxy) : null });
}

function proxyReasonText(reason) {
  if (reason === 'proxy_scheme') return '只支持 http:// 或 https:// 的代理地址（SOCKS 需要另装的 agent）';
  if (reason === 'proxy_too_long') return '代理地址过长';
  if (reason === 'proxy_unparsable') return '看不出来这是一个地址';
  if (reason === 'proxy_host') return '缺少主机名';
  if (reason === 'no_session') return '缺少浏览会话 id';
  return '代理地址不可用';
}

export async function POST(request) {
  const body = await readBody(request);
  if (!body) return json({ ok: false, error: 'bad_json' }, 400);
  return apply(request, body);
}

/** `DELETE /api/browser/egress?session=…` clears one session without a body. */
export async function DELETE(request) {
  return apply(request, { proxy: '' });
}
