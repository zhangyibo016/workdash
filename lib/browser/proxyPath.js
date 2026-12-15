/**
 * lib/browser/proxyPath.js — the URL shape the /browser proxy speaks.
 *
 * A proxied page is served from
 *
 *     /api/browser/<session>/<token>/<upstream path>?<upstream query>
 *
 * `<token>` is the base64url of the upstream **origin**, and it lives in its own
 * path segment so that `<base href="/api/browser/<session>/<token>/<dir>/">`
 * makes every relative URL in the document resolve inside the proxy namespace
 * without any JavaScript — a `<base>` carrying a query string would not work,
 * because relative resolution drops the base's query.
 *
 * `<session>` is in the path for the same reason: the cookie jar is keyed by it,
 * and if it were only a `?s=` parameter then the top document would get cookies
 * while every `<img>`/`<link>`/`<script>` subresource lost them, which is
 * exactly the half-logged-in state that makes a proxy feel broken.
 *
 * Origins are ASCII: the WHATWG URL parser punycodes IDNA hostnames, so
 * `btoa`/`atob` are enough and this module runs in both Node and the browser.
 */

const PREFIX = '/api/browser/';

/** Client-generated browsing session id. Opaque, so keep it to path-safe bytes. */
const SESSION_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

/** Fallback jar key when a request arrives without a usable session id. */
export const ANON_SESSION = 'shared';

// Plain btoa/atob, not the UTF-8-safe wrappers: an origin is ASCII once the URL
// parser has punycoded the hostname, and `escape`/`unescape` are deprecated
// globals that a linter is entitled to reject.
function toBase64Url(text) {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(token) {
  const b64 = token.replace(/-/g, '+').replace(/_/g, '/');
  return atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
}

/** Stable, path-safe token for an origin (`https://example.com`). */
export function originToken(origin) {
  return toBase64Url(String(origin).replace(/\/+$/, ''));
}

/**
 * Validate a browsing session id. Anything odd degrades to the shared jar
 * rather than throwing: a missing id costs cookie isolation, not correctness.
 */
export function normalizeSession(value) {
  const text = String(value ?? '').trim();
  return SESSION_PATTERN.test(text) ? text : ANON_SESSION;
}

/**
 * Decode a token back to an origin. Returns null unless it is a clean http(s)
 * origin with no path, query, credentials or port surprises — the token is
 * attacker-controlled input, so it gets the same scrutiny as the URL it came from.
 */
export function parseOriginToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  let origin;
  try {
    origin = fromBase64Url(token);
  } catch {
    return null;
  }
  if (!/^https?:\/\//.test(origin)) return null;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || !url.hostname) return null;
  if (url.pathname !== '/' || url.search || url.hash) return null;
  return url.origin;
}

/** Where a browsing session's proxied documents live: `/api/browser/<session>/`. */
export function sessionRoot(session) {
  return `${PREFIX}${normalizeSession(session)}/`;
}

/**
 * Join session, token and an upstream pathname. The slashes are load-bearing: a
 * base64url token has no fixed length, so `…Q` + `docs/a.html` would otherwise
 * decode as one long token and route the request to the wrong host.
 *
 * A root path drops its trailing slash on purpose. `next start` answers
 * `/api/browser/<s>/<t>/` with a 308 to the slash-less form, so keeping it would
 * cost every visit to a site's root an extra round trip.
 *
 * A *non*-root trailing slash is the opposite problem: that 308 eats a slash the
 * upstream URL actually has, and `/search-services/suggestions/defaultlinks/`
 * (Apple's) or any `…/docs/` directory answers `404` without it. `next start`
 * leaves `%2F` alone, so that is what travels, and `reconstructTarget` puts it
 * back before dialing.
 */
export function joinProxy(session, token, pathname = '/', search = '', opts = {}) {
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
  let tail = path === '/' ? '' : path;
  if (tail.endsWith('/')) {
    if (!opts.keepTrailingSlash) tail = `${tail.slice(0, -1)}%2F`;
  } else if (/%2F$/i.test(tail)) {
    // 上游路径真的以“%2F”这三个字符结尾：多包一层，免得解码头尾不分。
    tail = `${tail.slice(0, -3)}%252F`;
  }
  return `${sessionRoot(session)}${token}${tail}${encodeQuery(search)}`;
}

/**
 * The upstream query travels as one encoded value under `wd`, not as the proxy
 * URL's own query.
 *
 * Because the edge does not keep a flag-style query intact: `…?imageMogr2/auto-
 * orient/…/ignore-error/1` (a key with no value and slashes inside it) arrives at
 * the route handler re-serialised as `…?imageMogr2%2Fauto-orient%2F…%2F1=`, and
 * forwarding that is how qiniu-backed image hosts answer `400 invalid ignore-error`
 * while the identical URL works from a browser. Percent-encoding is also lossy in
 * the other direction — `?a` and `?a=` are different queries that serialise the
 * same way — so the raw string is carried as one opaque value instead.
 */
export const QUERY_KEY = 'wd';

export function encodeQuery(search) {
  const raw = String(search || '');
  if (!raw) return '';
  const body = raw.startsWith('?') ? raw.slice(1) : raw;
  // 一个光秃秃的 `?` 不携带任何东西，留着只让 URL 更难看、更容易被中间层改写。
  if (!body) return '';
  return `?${QUERY_KEY}=${encodeURIComponent(body)}`;
}

/** Undo `encodeQuery`, and pass through a legacy raw query untouched. */
export function decodeQuery(search) {
  const raw = String(search || '');
  if (!raw) return '';
  const params = new URLSearchParams(raw);
  if (!params.has(QUERY_KEY)) return raw;
  const body = params.get(QUERY_KEY) || '';
  return body ? `?${body}` : '?';
}

/** Proxy path (relative to the app origin) for a target URL. */
export function toProxyPath(session, target) {
  const url = typeof target === 'string' ? new URL(target) : target;
  return joinProxy(session, originToken(url.origin), url.pathname, url.search);
}

/**
 * The `<base href>` for a proxied document: the directory the document lives in
 * upstream, inside the proxy namespace.
 *
 * Unlike `joinProxy` this always keeps its trailing slash, and that is not
 * cosmetic: without it a relative `style.css` would resolve as a sibling of the
 * token segment instead of a child of the site, and every asset at a site root
 * would 404.
 * @param {string} session
 * @param {string|URL} documentUrl
 */
export function toProxyBase(session, documentUrl) {
  const url = typeof documentUrl === 'string' ? new URL(documentUrl) : documentUrl;
  const cut = url.pathname.lastIndexOf('/');
  const dir = cut === -1 ? '/' : url.pathname.slice(0, cut + 1);
  // 基准地址要的是字面斜杠：相对地址靠它定位，转义成 %2F 会让解析器把最后一段
  // 当成文件名，整站的相对资源就都跑错目录了。
  const path = joinProxy(session, originToken(url.origin), dir, '', { keepTrailingSlash: true });
  return path.endsWith('/') ? path : `${path}/`;
}

/**
 * Split an incoming request pathname into `{session, token, origin, pathname}`.
 * Returns null when the URL is not a proxy path or the token does not decode.
 * @param {string} pathname e.g. `/api/browser/s1/<token>/docs/index.html`
 */
export function parseProxyRequest(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith(PREFIX)) return null;
  const rest = pathname.slice(PREFIX.length);
  const slash = rest.indexOf('/');
  const session = normalizeSession(slash === -1 ? rest : rest.slice(0, slash));
  const tail = slash === -1 ? '' : rest.slice(slash + 1);
  const nextSlash = tail.indexOf('/');
  const token = nextSlash === -1 ? tail : tail.slice(0, nextSlash);
  const subPath = nextSlash === -1 ? '' : tail.slice(nextSlash);
  const origin = parseOriginToken(token);
  if (!origin) return null;
  return { session, token, origin, pathname: subPath || '/' };
}

/** Rebuild the upstream absolute URL from a proxy pathname + search. */
export function reconstructTarget(origin, pathname, search = '') {
  let path = pathname && pathname.startsWith('/') ? pathname : `/${pathname || ''}`;
  // `joinProxy` 的对应面：先还原字面 `%252F`（上游路径真的以这三个字符结尾），
  // 再把结尾的 `%2F` 变回那条被 Next 的 308 吃掉的尾斜杠。
  if (/%252F$/i.test(path)) path = `${path.slice(0, -5)}%2F`;
  else if (/%2F$/i.test(path)) path = `${path.slice(0, -3)}/`;
  return `${origin}${path}${search || ''}`;
}

/** `true` when `href` points back into the proxy namespace. */
export function isProxyHref(href) {
  return typeof href === 'string' && href.includes(PREFIX);
}

/**
 * Where a proxied resource URL came from, when it is one of ours.
 * @returns {{session:string, target:string}|null}
 */
export function targetFromProxyHref(href) {
  const value = String(href || '');
  const at = value.indexOf(PREFIX);
  if (at === -1) return null;
  const tail = value.slice(at).split('#')[0];
  const queryAt = tail.indexOf('?');
  // `parseProxyRequest` wants a bare pathname: the query has to be peeled off
  // before parsing and re-attached after, or every proxied URL gains a doubled
  // `?a=1`.
  const parsed = parseProxyRequest(queryAt === -1 ? tail : tail.slice(0, queryAt));
  if (!parsed) return null;
  const search = queryAt === -1 ? '' : tail.slice(queryAt);
  return {
    session: parsed.session,
    // 解码回真正的上游地址：这个函数服务于“在真浏览器里打开这一页”，
    // 把 `wd=` 原样交给浏览器就等于又打开一次代理。
    target: reconstructTarget(parsed.origin, parsed.pathname, decodeQuery(search)),
  };
}

export { PREFIX as PROXY_PREFIX };
