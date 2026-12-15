/**
 * lib/browser/proxyHandler.js — the server half of /browser.
 *
 * Fetches one upstream document and hands it back as a same-origin response the
 * iframe can actually render. Three jobs, in this order:
 *
 *   1. decide whether this container may dial the target at all (urlPolicy),
 *   2. fetch it, validating every redirect hop,
 *   3. return it with the frame-blocking headers gone and its URLs rewritten
 *      into the proxy namespace (rewrite.js).
 *
 * Redirects are followed manually on purpose: `redirect: 'follow'` would let a
 * public host bounce the request to `http://127.0.0.1:9119` and the policy check
 * would only ever have seen the first URL.
 *
 * Response headers are rebuilt from an allowlist rather than filtered from the
 * upstream set, because the dangerous ones (X-Frame-Options, CSP,
 * Report-Only CSP, COOP/COEP, WWW-Authenticate) keep sprouting names, and a
 * stale denylist silently re-breaks framing.
 *
 * Kept out of the route file so it can be unit-tested against a stub fetch.
 */

import { wantsHtmlDocument, errorResponse, siteErrorSnippet } from './errorPage.js';
import { checkTarget, policyFromEnv } from './urlPolicy.js';
import { buildRewriteContext, rewriteCssUrls, rewriteHtml } from './rewrite.js';
import { ANON_SESSION, decodeQuery, parseProxyRequest, reconstructTarget } from './proxyPath.js';
import * as cookieJar from './cookieJar.js';
import { noteDocument, refererFor } from './docReferer.js';
import { egressFor, redact, validateProxyUrl } from './egressStore.js';
import { proxiedFetch as undiciProxiedFetch, proxyReachable as proxyReachableImpl } from './egressAgents.js';

const HOP_LIMIT = 5;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/** How much of a site's error body to quote back on the page. */
const ERROR_BODY_PREVIEW_BYTES = 8 * 1024;

/** A browser-shaped UA, because many sites 403 a `node` one and the page is useless. */
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

class ProxyError extends Error {
  constructor(reason, status = 400, detail = '') {
    super(reason);
    this.reason = reason;
    this.status = status;
    // undici hides the real cause in `error.cause.code`; keeping it is what lets
    // the error page tell ECONNREFUSED apart from a TLS mismatch.
    this.detail = detail;
  }
}

// 代理那一跳用的是「项目里装的 undici」的 fetch，不是全局 fetch —— 全局那个只认
// 自己内置副本的 dispatcher，收到外来的 ProxyAgent 会报 `invalid onRequestStart
// method`。测试把这个函数换掉，免得每个用例都要起一个真代理。
let proxiedFetchImpl = undiciProxiedFetch;

/** 测试桩。传非函数则恢复真实现。 */
export function setEgressFetcherForTests(fn) {
  proxiedFetchImpl = typeof fn === 'function' ? fn : undiciProxiedFetch;
}

// 「代理超时」有两种相反的原因，光看 fetch 分不出来，所以要真的去连一下代理端口。
// 测试换掉它，免得每个用例都要起一个真 socket。
let proxyProbeImpl = proxyReachableImpl;

/** 测试桩。传非函数则恢复真实现。 */
export function setProxyProbeForTests(fn) {
  proxyProbeImpl = typeof fn === 'function' ? fn : proxyReachableImpl;
}

let warnedBadEgressPin = false;

/**
 * 这一条请求从哪个代理地址出去（没有就直连）。
 *
 * 顺序是「服务端固定 > 本会话自己填的」：`BROWSER_PROXY_UPSTREAM_URL` 是给运维留的
 * 兜底 —— 部署到只有一个出口的环境时，不该由页面里的一次点击决定流量从哪走。
 * 会话级的地址来自工具栏（/api/browser/egress），按 URL 里的 session id 查找，
 * 所以图片、XHR、视频分片这些子请求也一起走它，不需要页面自己带任何头。
 */
export function resolveEgress(policy, sessionId) {
  const explicit = policy && policy.egressProxy;
  if (explicit) return String(explicit);
  const pin = policy && policy.egressPin;
  if (pin) {
    const checked = validateProxyUrl(pin);
    if (checked.ok) return checked.proxy;
    if (!warnedBadEgressPin) {
      warnedBadEgressPin = true;
      console.warn(`[browser] BROWSER_PROXY_UPSTREAM_URL 用不了（${checked.reason}），按直连处理`);
    }
    return null;
  }
  if (policy && policy.allowUserEgress === false) return null;
  return egressFor(sessionId);
}

function isHtml(type) {
  return /text\/html|application\/xhtml\+xml/i.test(type || '');
}

function isCss(type) {
  return /text\/css/i.test(type || '');
}

/**
 * The absolute upstream URL a proxy request stands for, plus its browsing
 * session. Takes the *incoming pathname* rather than Next's decoded `params`
 * array: rejoining decoded segments would turn an upstream `%2F` back into a
 * path separator and change which resource is fetched.
 * @param {string} pathname e.g. `/api/browser/<session>/<token>/docs/a.html`
 * @param {string} search
 * @returns {{session:string, target:string}|null}
 */
export function resolveRequest(pathname, search = '') {
  const parsed = parseProxyRequest(pathname);
  if (!parsed) return null;
  // 上游的 query 是以一个编码值（`wd=`）搭便车的，见 proxyPath.encodeQuery：
  // 边缘层不会原样保留 `?imageMogr2/a/b/1` 这种“无值键”的查询串，会把它重新序列化
  // 成 `%2F` 加尾随 `=`，图床于是回 400。这里解码回用户真正请求的那一条。
  return {
    session: parsed.session,
    target: reconstructTarget(parsed.origin, parsed.pathname, decodeQuery(search)),
  };
}

const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '0.0.0.0', '::1'];

/**
 * Methods that carry a request body. They are also the ones that *change*
 * something upstream, so they get their own switch
 * (`BROWSER_PROXY_ALLOW_WRITES`) and their own size cap.
 */
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Headers that must not travel: the hop-by-hop ones, the ones this app owns
 * (`cookie` carries the dashboard's own session, so copying it would hand it to
 * every site browsed; `origin`/`referer` are synthesised from the tab's page),
 * the proxy's own markers, and `authorization` — a WorkDash deployment behind
 * basic auth would otherwise send that credential to every site typed here.
 */
const BLOCKED_REQUEST_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'cookie',
  'cookie2',
  'authorization',
  'proxy-authorization',
  'origin',
  'referer',
  'via',
  'max-forwards',
  'x-browser-session',
  'x-browser-note',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
]);

/** 请求体先收进内存（上限 `maxWriteBytes`），逐跳重发时才能同一份字节再用一次。 */
async function readOutgoingBody(request, policy) {
  const cap = policy.maxWriteBytes || 8 * 1024 * 1024;
  const declared = Number(request.headers.get('content-length') || '');
  // 先看声明的长度：超长的大文件没必要先整个读进内存再拒绝。
  if (Number.isFinite(declared) && declared > cap) throw new ProxyError('body_too_large', 413, String(declared));
  const buf = Buffer.from(await request.arrayBuffer());
  if (buf.length > cap) throw new ProxyError('body_too_large', 413, String(buf.length));
  // 空请求体按“没有请求体”处理：POST 带 0 字节是常见写法，附上 body 反而让
  // 一些上游算错 content-length。
  return buf.length ? buf : null;
}

function defaultPortFor(protocol) {
  return protocol === 'https:' ? '443' : '80';
}

/** `host:port` / `host` / `[v6]:port` split, brackets removed. */
function splitHostPort(value) {
  const raw = String(value || '').split(',')[0].trim();
  if (!raw) return ['', ''];
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    const rest = raw.slice(end + 1);
    return [raw.slice(1, end), rest.startsWith(':') ? rest.slice(1) : ''];
  }
  const colon = raw.indexOf(':');
  if (colon === -1) return [raw, ''];
  // More than one colon without brackets is a bare IPv6 literal, not a port.
  if (raw.indexOf(':', colon + 1) !== -1) return [raw, ''];
  return [raw.slice(0, colon), raw.slice(colon + 1)];
}

/**
 * Every host[:port] that means "this app", from the point of view of the process
 * doing the fetching. Needed in several identities at once: the address Next built
 * the request URL from (`0.0.0.0:3001`), the loopback aliases of that same listening
 * port, and the host[:port] the browser actually used (`Host`, `X-Forwarded-Host`),
 * which is the one a page can reach when the port is published on the host.
 *
 * Aliases are pinned to a port rather than added bare on purpose: refusing every
 * `127.0.0.1` would break browsing another service on this machine, which is what
 * `BROWSER_PROXY_ALLOW_PRIVATE=true` is for.
 *
 * @param {{origin: string, request: Request}} input
 * @returns {string[]}
 */
export function selfHostPatterns({ origin, request }) {
  const out = new Set();
  const add = (hostname, port) => {
    const name = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (name) out.add(port ? `${name}:${port}` : name);
  };
  const addAliasesFor = (port) => {
    if (port) LOOPBACK_NAMES.forEach((name) => add(name, port));
  };

  let incoming = null;
  try {
    incoming = new URL(request.url);
  } catch {
    incoming = null;
  }
  for (const url of [incoming, origin ? newSafeUrl(origin) : null]) {
    if (!url) continue;
    const port = url.port || defaultPortFor(url.protocol);
    add(url.hostname, port);
    addAliasesFor(port);
  }

  const headerHost = request.headers?.get?.('host') || '';
  const [headerName, headerPort] = splitHostPort(headerHost);
  if (headerName) {
    add(headerName, headerPort || defaultPortFor(incoming?.protocol || 'http:'));
    addAliasesFor(headerPort);
  }
  const forwarded = request.headers?.get?.('x-forwarded-host') || '';
  const [forwardName, forwardPort] = splitHostPort(forwarded);
  if (forwardName) add(forwardName, forwardPort || request.headers?.get?.('x-forwarded-port') || '');

  return [...out];
}

function newSafeUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * What upstream sees. Everything the page sent except the hop-by-hop headers and
 * the ones this app owns.
 *
 * The old allowlist (accept / user-agent / range) was enough for static pages but
 * not for APIs: Bilibili's ticket endpoint needs `content-type: application/json`
 * plus its `x-bili-*` headers, and a request missing them comes back as `-352` —
 * which the player shows as「网络状况异常」and the video never starts. Forwarding
 * the set instead of a whitelist is what makes an XHR look like the page's own.
 *
 * @param {{body?: Buffer|null, method?: string}} [extra] 带请求体时补齐长度与 Origin
 */
export function buildUpstreamHeaders(request, targetUrl, sessionId, policy, extra = {}) {
  const headers = {};
  const incoming = request.headers;
  if (typeof incoming?.forEach === 'function') {
    incoming.forEach((value, name) => {
      if (BLOCKED_REQUEST_HEADERS.has(name) || !value) return;
      headers[name] = value;
    });
  } else {
    for (const [name, value] of Object.entries(incoming || {})) {
      if (BLOCKED_REQUEST_HEADERS.has(String(name).toLowerCase()) || !value) continue;
      headers[String(name).toLowerCase()] = String(value);
    }
  }
  if (!headers['user-agent']) headers['user-agent'] = DEFAULT_USER_AGENT;
  // Hotlink-protecting CDNs answer 403 to a request that cannot say which page it
  // came from, so the proxy cites the document this tab is looking at. How much of
  // it travels is the page's own call — `Referrer-Policy`, defaulting to what a
  // browser does: the full address to the site's own hosts, only the origin to
  // everyone else. A third-party pixel never learns which article was open.
  if (policy.forwardReferer !== false && sessionId) {
    const cited = refererFor(sessionId, targetUrl);
    if (cited) headers.referer = cited;
  }
  // Upstream sees an uncompressed body: we decode and rewrite it ourselves.
  headers['accept-encoding'] = 'identity';
  // Cookies come only from our own jar, scoped to this host. Copying the
  // incoming Cookie header would hand the dashboard session to every site
  // that gets browsed.
  if (policy.cookieJar && sessionId) {
    try {
      const stored = cookieJar.headerFor(sessionId, new URL(targetUrl).host);
      if (stored) headers.cookie = stored;
    } catch {
      /* unparsable target: the policy check rejects it next anyway */
    }
  }
  // 请求体是从内存里重发的，长度要按真实字节算（进来的那条 `content-length` 属于
  // 工作台这一跳，且分块传输时根本没有）。
  if (extra.body) headers['content-length'] = String(extra.body.length);
  // 带方法的写请求补一个同源 Origin：页面是在自己的代理命名空间里发的这条 XHR，
  // 上游的 CSRF 检查看到的就该是「本站页面发的同源请求」，否则它按跨站请求拒掉。
  if (BODY_METHODS.has(String(extra.method || '').toUpperCase())) {
    const hop = newSafeUrl(targetUrl);
    if (hop) headers.origin = hop.origin;
  }
  return headers;
}

function recordCookies(response, url, sessionId, policy) {
  if (!policy.cookieJar || !sessionId) return;
  let host;
  try {
    host = new URL(url).host;
  } catch {
    return;
  }
  const values =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
  for (const setCookie of values) cookieJar.store(sessionId, host, setCookie);
}

/**
 * Fetch upstream, following redirects ourselves so each hop passes the policy.
 * @returns {Promise<{response: Response, finalUrl: string}>}
 */
async function fetchUpstream(startUrl, request, policy, sessionId, selfHosts, body = null) {
  const method0 = String(request.method || 'GET').toUpperCase();
  if (BODY_METHODS.has(method0) && policy.allowWrites === false) {
    // 写方法要能在拨号前就拒掉：策略放行内网时（allowPrivate），一条 POST 足够
    // 打到本机服务上留下状态，不是「读一下」那么简单。
    throw new ProxyError('method_not_supported', 405);
  }
  const egress = resolveEgress(policy, sessionId);
  let url = startUrl;
  let method = method0;
  // 只有真正带体的方法才把字节发出去；GET/HEAD 一律不带。
  let payload = BODY_METHODS.has(method) ? body : null;
  let response = null;
  let referer = '';

  for (let hop = 0; hop <= HOP_LIMIT; hop += 1) {
    // Re-checked on every hop, with the same self-origin list: a redirect is how a
    // public host gets you dialled back into this app's own port.
    const verdict = checkTarget(url, { ...policy, selfHost: selfHosts });
    if (!verdict.ok) {
      throw new ProxyError(verdict.reason, verdict.reason === 'private_address' ? 403 : 400);
    }

    const headers = buildUpstreamHeaders(request, url, sessionId, policy, { body: payload, method });
    if (referer) headers.referer = referer;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), policy.timeoutMs);
    try {
      const init = {
        method,
        headers,
        body: payload,
        redirect: 'manual',
        signal: controller.signal,
      };
      // 设了出网代理时换 undici 自己的 fetch：全局 fetch 不认外来的 dispatcher。
      response = egress ? await proxiedFetchImpl(egress, url, init) : await fetch(url, init);
    } catch (error) {
      if (error instanceof ProxyError) throw error;
      // 走代理时，连不上的一定是代理本身：目标站的失败会以代理返回的 HTTP 状态
      // （多半是 502）到达，而不是以 ECONNREFUSED 出现。报成「站点 unreachable」会把
      // 人引去查网址，而真正该改的是工具栏里那一格。
      if (error && error.reason === 'egress_unavailable') {
        throw new ProxyError('egress_unavailable', 502, String(error.detail || ''));
      }
      // undici hides the real cause one level down: `fetch failed` +
      // `error.cause.code`. A connect timeout is a timeout even though the name
      // says TypeError, and the difference matters for what the user is told.
      // Only *named* errnos are worth carrying: when our own timer fires the
      // error is a DOMException whose `code` is the legacy number `20`, which
      // tells the user nothing and matches no connection-failure pattern — so
      // the plaintext retry below would never even be considered.
      const cause = error?.cause?.code ?? error?.code;
      const code = typeof cause === 'string' ? cause : '';
      const timedOut =
        error?.name === 'AbortError' ||
        error?.name === 'TimeoutError' ||
        error?.cause?.name === 'AbortError' ||
        error?.cause?.name === 'TimeoutError' ||
        /TIMEOUT/i.test(code);
      if (egress) {
        // 超时不一定是代理的错。代理端口好好接着电话、慢的是它上游的站，和代理根本没
        // 有人在听，看起来是同一个超时；该给的建议却相反（一个别动工具栏，一个去改）。
        // 所以真的去连一次代理的 TCP 端口，用它能连上来分开这两种情况。
        if (timedOut) {
          const alive = await proxyProbeImpl(egress);
          if (alive.ok) throw new ProxyError('upstream_timeout', 502, `TIMEOUT via ${redact(egress)}`);
        }
        throw new ProxyError(
          'egress_unreachable',
          502,
          code || (timedOut ? 'TIMEOUT' : 'PROXY_CONNECT_FAILED'),
        );
      }
      throw new ProxyError(timedOut ? 'upstream_timeout' : 'upstream_unreachable', 502, code);
    } finally {
      clearTimeout(timer);
    }

    recordCookies(response, url, sessionId, policy);
    if (!REDIRECT_STATUS.has(response.status)) break;
    if (hop === HOP_LIMIT) {
      // Handing the 3xx through would be worse than failing: the response
      // builder drops `Location` (it is upstream-scoped and lets a page bounce
      // the frame anywhere), so an iframe would get a location-less 302 and show
      // a network error instead of a reason.
      throw new ProxyError('too_many_redirects', 502);
    }
    const location = response.headers.get('location');
    if (!location) break;
    let next;
    try {
      next = new URL(location, url);
    } catch {
      throw new ProxyError('bad_redirect', 502);
    }
    referer = url;
    url = next.toString();
    // 浏览器在 301/302/303 之后会把 POST 变成 GET 并丢掉请求体（只有 307/308 保留
    // 方法和体）。照原样重发的话，表单提交会跟着 303 再打一次写接口 —— 同一笔
    // 操作被执行两遍。
    if (payload && (response.status === 301 || response.status === 302 || response.status === 303)) {
      method = 'GET';
      payload = null;
    }
  }

  if (!response) throw new ProxyError('upstream_unreachable', 502);
  return { response, finalUrl: url };
}

/**
 * The address bar guesses `https://` for a bare `host:port`, which is wrong for
 * most self-hosted services. When the host is on this network *and* the failure
 * is at the connection level, try the same URL over plain HTTP once.
 *
 * Deliberately narrow: a public host that fails TLS is never downgraded (that is
 * how a stripped connection looks), and a certificate error is never downgraded
 * either — there the other side did speak TLS, so the answer is to fix the
 * certificate, not to abandon it.
 */
/**
 * How long to wait on the https attempt the address bar guessed at.
 *
 * A service on this network usually speaks plain HTTP, and a TLS ClientHello to
 * it does not fail fast — it hangs until the timeout, so the user watches a
 * spinner for the entire budget before the retry that actually works even
 * starts. Since a plaintext retry is already planned for exactly this case, the
 * speculative attempt gets a short leash. Public hosts keep the full budget:
 * there a slow handshake is not a reason to try plaintext.
 */
export function firstAttemptTimeout(target, verdict, policy) {
  const full = Number(policy && policy.timeoutMs) || 15000;
  if (!verdict || !verdict.private) return full;
  if (!/^https:\/\//i.test(String(target))) return full;
  return Math.min(full, 6000);
}

function plaintextTarget(target, error, verdict, policy, selfHosts) {
  if (!verdict?.private || !/^https:\/\//i.test(String(target))) return null;
  // Usually undici hands us an errno. But the first https attempt may also have
  // been cut short by *our own* timer — `firstAttemptTimeout` below gives it a
  // short leash precisely because a plaintext retry is planned — and an abort
  // carries no code at all. That is still a connection-level failure, so treat
  // the reason as the code when there is no code.
  const code = String(error?.detail || '') || (error?.reason === 'upstream_timeout' ? 'TIMEOUT' : '');
  if (!code) return null;
  if (/CERT|UNABLE_TO_VERIFY|SELF_SIGNED|UNKNOWN_CA|EXPIRED|REVOKED|HOSTNAME_MISMATCH|ALTNAME/i.test(code)) return null;
  if (!/CONNREFUSED|CONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH|TIMEOUT|SSL|TLS|WRONG_VERSION|DECODING_FAILURE|RECORD_LAYER/i.test(code)) {
    return null;
  }
  let alt;
  try {
    alt = new URL(target);
  } catch {
    return null;
  }
  alt.protocol = 'http:';
  // Same policy pass on the new URL: the port changed, so the self-reference and
  // allow/block lists have to be re-decided rather than inherited.
  return checkTarget(alt.toString(), { ...policy, selfHost: selfHosts }).ok ? alt.toString() : null;
}

/**
 * Rebuild the response headers we are willing to emit. Allowlist, not denylist:
 * everything not named here is dropped, which is the only way `Content-Length`
 * (now wrong, we transformed the body) and any future framing header can be
 * guaranteed absent.
 */
/**
 * Media needs its own ceiling. `streamCapped` cuts a body that runs past the
 * limit, and a half-delivered JPEG is a broken image while a half-delivered
 * video is a player that never starts — for these types an honest 413 is worth
 * more than a quietly truncated byte stream.
 */
function isMedia(type) {
  return /^(image|video|audio)\//i.test(type) || /\/(x-)?font(-t)?t|^font\//i.test(type) || /application\/wasm/i.test(type);
}

function buildResponseHeaders(response) {
  const headers = new Headers();
  const type = response.headers.get('content-type');
  if (type) headers.set('content-type', type);
  const cache = response.headers.get('cache-control') || '';
  // Upstream `public, max-age=31536000` would pin a stale page in the browser
  // for a year; a proxied document has to stay re-fetchable.
  headers.set(
    'cache-control',
    /no-(store|cache)/i.test(cache) ? 'no-store' : 'private, max-age=60',
  );
  const vary = response.headers.get('vary');
  if (vary) headers.set('vary', vary);
  // 视频/音频播放器靠这几个头工作：拖动进度条发的是 Range 请求，回的是 206 +
  // Content-Range。丢掉它们，播放器就以为整段都在手里，seek 一按就黑屏。
  // 校验值本身：只带我们自己的 origin，绝不许上游借这些头指定下载或换 MIME。
  const range = response.headers.get('content-range');
  if (range && /^bytes \d+-\d+(\/\d+|\/\*)$/i.test(range)) headers.set('content-range', range);
  const acceptRanges = response.headers.get('accept-ranges');
  if (acceptRanges && /^bytes$/i.test(acceptRanges)) headers.set('accept-ranges', 'bytes');
  const etag = response.headers.get('etag');
  if (etag) headers.set('etag', etag.slice(0, 200));
  const lastModified = response.headers.get('last-modified');
  if (lastModified) headers.set('last-modified', lastModified.slice(0, 64));
  const disposition = response.headers.get('content-disposition');
  // Keep a download's filename, but never let upstream dictate our origin's
  // attachment semantics for a document we have rewritten.
  if (disposition && !isHtml(type)) headers.set('content-disposition', disposition);
  // Only this dashboard may frame what we serve, and nothing may index it.
  headers.set('content-security-policy', "frame-ancestors 'self'");
  headers.set('x-robots-tag', 'noindex, nofollow, noarchive');
  headers.set('referrer-policy', 'no-referrer');
  return headers;
}

/**
 * Read at most `maxBytes` of a body as text, always returning a string. Used for
 * error previews, where the alternative is falling through to a second read of a
 * stream this call already locked.
 */
async function readTextPrefix(response, maxBytes) {
  if (!response.body) return '';
  const chunks = [];
  let seen = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      seen += next.value.byteLength;
      if (seen >= maxBytes) break;
    }
  } catch {
    // A body that dies halfway still gets the page we already decided to show.
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
  const buffer = new Uint8Array(seen);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer.subarray(0, maxBytes));
}

async function readCapped(response, maxBytes) {
  try {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) return null;
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  } catch {
    return null;
  }
}

/**
 * `strict` is for media: past the limit the stream is *errored* instead of
 * closed. A closed stream hands the browser a truncated JPEG or half a video,
 * which renders as a broken image or a player stuck on the poster frame with no
 * explanation; an errored stream shows as one failed request, which is the
 * honest answer and what the failure log picks up.
 */
function streamCapped(response, headers, maxBytes, strict = false) {
  if (!response.body) {
    return new Response(null, { status: response.status, statusText: response.statusText, headers });
  }
  let seen = 0;
  const reader = response.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        seen += next.value.byteLength;
        if (seen > maxBytes) {
          if (strict) {
            headers.delete('content-length');
            controller.error(new Error('media exceeded the proxy size limit'));
            return;
          }
          // Truncate rather than fail: a half-loaded image is a broken icon, a
          // 500 would be a broken page.
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch {
        controller.close();
      }
    },
    async cancel() {
      try {
        await reader.cancel();
      } catch {
        /* already closed */
      }
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Serve one proxied request.
 * @param {{request: Request, params?: {path?: string[]}, policy?: Object, selfOrigin?: string}} input
 * @returns {Promise<Response>}
 */
export async function handleProxyRequest({ request, policy, selfOrigin }) {
  const activePolicy = policy || policyFromEnv();
  const origin = selfOrigin || new URL(request.url).origin;
  const incoming = new URL(request.url);
  const selfHosts = selfHostPatterns({ origin, request });
  const resolved = resolveRequest(incoming.pathname, incoming.search);
  // 出网代理要在第一条失败之前就定下来：日志和错误页都得说清是「站点连不上」还是
  // 「你填的代理连不上」。声明在这里是因为下面的 `fail` 会读它 —— `fail` 在
  // `if (!resolved)` 那条早退分支里就会被调用。
  let egress = null;
  // A failure has two readers: the frame (a document) and the page's own scripts
  // (`response.json()`). `fail` picks the shape per request — see errorPage.js.
  const fail = (reason, status, extra = {}, target = '') => {
    // The frame shows the user why; this is the record for whoever is asked
    // afterwards. `docker logs <app> | grep '\[browser\]'` answers "which sites
    // fail and why" — the failure class differs (unreachable here vs. blocked by
    // policy) and the fix differs with it. Only failures are logged, so a normal
    // browse session stays quiet.
    console.warn(
      `[browser] ${status} ${reason} ${target || '<unparsed>'}${request.method !== 'GET' ? ` method=${request.method}` : ''}${egress ? ` via=${new URL(egress).host}` : ''}`,
    );
    // 失败也要说清这一跳挂的是哪个代理。「站点没回答」和「你填的代理没起来」在错误页
    // 上是两句话，工具栏那边得能对照；头里带的是打了码的地址，密码不会出去。
    const failed = errorResponse(reason, status, { request, target, extra });
    if (egress) failed.headers.set('x-browser-egress', redact(egress));
    return failed;
  };
  if (!resolved) return fail('bad_token', 400);
  const { session, target } = resolved;

  const verdict = checkTarget(target, { ...activePolicy, selfHost: selfHosts });
  if (!verdict.ok) {
    return fail(
      verdict.reason,
      verdict.reason === 'private_address' ? 403 : 400,
      { host: new URL(target).host },
      target,
    );
  }

  // The session id is part of the URL (see proxyPath.js) so that subresources
  // carry it too; `x-browser-session` is a fallback for hand-rolled callers.
  const sessionId = session === ANON_SESSION ? request.headers.get('x-browser-session') : session;
  egress = resolveEgress(activePolicy, sessionId);

  // 写方法（POST/PUT/PATCH/DELETE）：默认开，`BROWSER_PROXY_ALLOW_WRITES=false` 关掉
  // 就退回 405。请求体先按上限收进内存，再逐跳重发——重定向后同一份字节还要用一次，
  // 流式转发改不成两次拨号。
  const outgoingMethod = String(request.method || 'GET').toUpperCase();
  let outgoing = null;
  if (BODY_METHODS.has(outgoingMethod)) {
    if (activePolicy.allowWrites === false) return fail('method_not_supported', 405, {}, target);
    try {
      outgoing = await readOutgoingBody(request, activePolicy);
    } catch (error) {
      if (!(error instanceof ProxyError)) throw error;
      return fail(error.reason, error.status, { limit_bytes: activePolicy.maxWriteBytes }, target);
    }
  }

  let result;
  try {
    result = await fetchUpstream(
      target,
      request,
      {
        ...activePolicy,
        timeoutMs: firstAttemptTimeout(target, verdict, activePolicy),
        egressProxy: egress,
      },
      sessionId,
      selfHosts,
      outgoing,
    );
  } catch (error) {
    if (!(error instanceof ProxyError)) throw error;
    // Retrying as plain HTTP is only defensible for a service on this network
    // that never spoke TLS in the first place; for anything on the public
    // internet a failed handshake is a reason to stop, not to downgrade.
    const alt = plaintextTarget(target, error, verdict, activePolicy, selfHosts);
    let retried = null;
    if (alt) {
      try {
        retried = await fetchUpstream(
          alt,
          request,
          { ...activePolicy, egressProxy: egress },
          sessionId,
          selfHosts,
          outgoing,
        );
      } catch {
        // Report the address the user typed, not the guess: two failures on the
        // page read as noise.
        retried = null;
      }
    }
    if (!retried) return fail(error.reason, error.status, error.detail ? { detail: error.detail } : {}, target);
    console.warn(`[browser] https 未连通，改用 http 打开 ${new URL(alt).host}`);
    result = { ...retried, downgraded: true };
  }
  const { response, finalUrl } = result;
  const headers = buildResponseHeaders(response);
  // Honest trace of what was actually fetched: the address bar shows the https
  // text the user typed, the page came over http.
  if (result.downgraded) headers.set('x-browser-note', 'downgraded-to-http');
  // 这一条确实是从工具栏里那个代理出去的（密码不留）。它让「流量到底走了哪儿」在
  // 开发者工具里一眼可见，也让探测脚本能断言设置生效了，而不是靠猜。
  if (egress) headers.set('x-browser-egress', redact(egress));
  const type = response.headers.get('content-type') || '';

  // An error that is not a document lands in a document slot: the frame would show
  // `{"detail":"Invalid Host header…"}` as text, which looks like our failure. Wrap
  // it in the error page — for navigations only, quoting what the site said rather
  // than pretending it loaded.
  if (
    response.status >= 400 &&
    request.method === 'GET' &&
    !isHtml(type) &&
    wantsHtmlDocument(request)
  ) {
    // Nothing may read this body after the branch is taken, so the read here has to
    // succeed-or-be-empty rather than bail on size: `readCapped` returns null past
    // its limit, and the fall-through then hits an already-locked stream.
    const text = await readTextPrefix(response, ERROR_BODY_PREVIEW_BYTES);
    return fail('upstream_status', response.status, { site_message: siteErrorSnippet(text) }, finalUrl);
  }

  if (isHtml(type)) {
    const html = await readCapped(response, activePolicy.maxBytes);
    if (html === null) return fail('too_large', 413, {}, finalUrl);
    // Remember what this tab is looking at: the images and scripts it loads next
    // have to cite it, or the site's own CDN answers them 403. The page's own
    // Referrer-Policy travels with it, so it decides how much of that address is
    // repeated to anybody else.
    if (wantsHtmlDocument(request)) {
      noteDocument(sessionId || session, finalUrl, response.headers.get('referrer-policy') || '');
    }
    // Error pages (404/500 HTML) are returned as-is: rewriting a host's "404"
    // into a navigable document suggests the link worked.
    const body =
      response.status >= 400
        ? html
        : rewriteHtml(html, buildRewriteContext(sessionId || session, finalUrl, origin));
    // 正文被改写，长度就变了：留着上游的 content-length，浏览器会按旧长度截断
    // 页面（`<html>` 拿到一半），页尾脚本与图片一起消失。
    if (body !== html) headers.delete('content-length');
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  }

  if (isCss(type)) {
    const css = await readCapped(response, activePolicy.maxBytes);
    if (css === null) return fail('too_large', 413, {}, finalUrl);
    const rewritten = rewriteCssUrls(sessionId || session, css, finalUrl);
    if (rewritten !== css) headers.delete('content-length');
    return new Response(rewritten, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const isPartial = response.status === 206;
  // 图片/视频/音频/字体给单独的天花板：8MB 对文档合理，媒体不是。截断半张 JPEG
  // 或半个 mp4 只会得到“打不开”，所以宁可整条拒绝，也不交一半出去。
  const cap = isMedia(type) ? activePolicy.mediaMaxBytes || activePolicy.maxBytes : activePolicy.maxBytes;
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared && declared > cap) {
    // 分片响应少给一段，播放器会自己再请求下一段，比整条拒绝好；但必须摘掉
    // content-length —— 留着它，播放器会等一段永远填不满的字节。
    if (isPartial) headers.delete('content-length');
    else return fail('too_large', 413, { limit_bytes: String(cap) }, finalUrl);
  }
  // 这条分支的正文原样透传，所以上游报的长度就是我们要发出的字节数：留着它，
  // 播放器才知道总时长能算进度。上面两条改写分支不能留，因为正文被我们改过了。
  if (declared) headers.set('content-length', String(declared));

  return streamCapped(response, headers, cap, isMedia(type) || isPartial);
}

export { HOP_LIMIT, ProxyError };
