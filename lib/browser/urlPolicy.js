/**
 * lib/browser/urlPolicy.js — address-bar parsing and the SSRF policy.
 *
 * The browser page fetches arbitrary web pages from the app container, so every
 * target must be judged before anything dials it. On a private network an open
 * proxy is not a convenience, it is a hole: "let me fetch a page" becomes "let
 * me read whatever this container can reach" — Hermes on loopback, the database,
 * the cloud metadata endpoint. So the rules live here as pure functions with no
 * I/O and no env reads, which keeps them unit-testable and shared by the route.
 *
 * Nothing here decides on its own: callers pass an options object (see
 * `policyFromEnv`) and get a verdict back.
 */

/** Refuse anything that is not plain http(s). `file:`/`gopher:`/`data:` in a URL slot is a classic SSRF pivot. */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/** Hostnames that always mean "this machine" or "this network", whatever DNS says later. */
const ALWAYS_BLOCKED_SUFFIXES = [
  '.local',
  '.localhost',
  '.internal',
  '.home.arpa',
  '.localdomain',
  '.lan',
  '.intranet',
];

/** Reserved/link-local ranges that cloud providers answer on (IMDS). */
const BLOCKED_IPV4_EXACT = new Set([
  '0.0.0.0',
  '100.100.100.200', // Alibaba Cloud IMDS
]);

const SEARCH_ENGINES = {
  bing: 'https://www.bing.com/search?q=',
  ddg: 'https://html.duckduckgo.com/html/?q=',
  google: 'https://www.google.com/search?q=',
  baidu: 'https://www.baidu.com/s?wd=',
};

/**
 * Default engine for keyword searches. Bing because it answers from networks
 * where DuckDuckGo's no-JS endpoint does not (verified from this host: DDG
 * times out, Bing returns 200), and its result page renders without JavaScript,
 * which a rewriting proxy needs. Override with BROWSER_SEARCH_ENGINE.
 */
const DEFAULT_SEARCH_ENGINE = SEARCH_ENGINES.bing;

function trim(value) {
  return String(value ?? '').trim();
}

/**
 * IPv4 dotted quad → octets, or null. Rejects anything with leading zeros
 * (`010.0.0.1` is parsed as octal by some resolvers — an old SSRF trick),
 * out-of-range octets, and non-quad forms like `1.2.3`.
 */
export function parseIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** True when an IPv4 address must not be fetched: loopback, RFC1918, link-local, CGNAT, multicast. */
export function isPrivateIpv4(octets) {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local + IMDS
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 192 && b === 0) return true; // 192.0.0/24 + 192.0.2/24 docs
  if (a >= 224) return true; // multicast + reserved
  return false;
}

/**
 * IPv6 literal (no brackets) → privacy verdict. Covers ::1, ::, ULA (fc00::/7),
 * link-local (fe80::/10), the v4-mapped form, and 6to4 (2002::/16), which is
 * included because `2002:c0a8:0100::1` encodes 192.168.1.0 and would otherwise
 * walk straight past a v4-only check.
 */
export function isPrivateIpv6(raw) {
  const host = raw.toLowerCase();
  if (!host.includes(':')) return false;
  if (!/^[0-9a-f:.]+$/.test(host)) return true; // malformed literal: refuse it
  if (host === '::' || host === '::1') return true;

  // v4-mapped / v4-compatible tail: `::ffff:127.0.0.1`, `::127.0.0.1`
  const v4Tail = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (v4Tail) {
    const octets = parseIpv4(v4Tail[1]);
    if (!octets) return true;
    if (isPrivateIpv4(octets)) return true;
    // A non-private v4 tail inside `::ffff:` is still a global address.
    if (!host.startsWith('::')) return false;
    return false;
  }

  const head = host.split(':')[0] || host;
  if (/^f[cd][0-9a-f]{2}:/i.test(head) || /^f[cd]/.test(head)) {
    return true; // ULA fc00::/7
  }
  if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) {
    return true; // link-local fe80::/10
  }
  if (host.startsWith('ff')) return true; // multicast
  if (host.startsWith('2002:') && host.replace(/:/g, '').length >= 12) {
    // 6to4: the 32 bits after the 2002::/16 prefix are an embedded IPv4 in hex.
    const hex = host.replace(/:/g, '').slice(4, 12);
    if (/^[0-9a-f]{8}$/.test(hex)) {
      const octets = [0, 2, 4, 6].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
      if (isPrivateIpv4(octets)) return true;
    }
  }
  return false;
}

/**
 * Is this hostname (already lowercased, brackets stripped) off-limits for the
 * proxy? True for IP literals in private ranges, loopback names, and the
 * suffixes that mean "internal" regardless of what DNS later resolves.
 */
export function isPrivateHostname(input) {
  // A trailing dot is the FQDN form of the same name; `localhost.` resolves
  // exactly like `localhost`, so it must not be a way around this check.
  const host = stripBrackets(trim(input).toLowerCase()).replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (ALWAYS_BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  // Single-label names resolve through the docker/search domain: far too easy
  // to hit `db`, `redis`, `hermes`. Only dotted names are treated as real hosts.
  if (!host.includes('.') && !parseIpv4(host) && !host.includes(':')) return true;

  const v4 = parseIpv4(host);
  if (v4) return isPrivateIpv4(v4) || BLOCKED_IPV4_EXACT.has(host);

  if (host.includes(':')) return isPrivateIpv6(host);
  return false;
}

function stripBrackets(host) {
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
}

/** Exact host (with port) match, or parent-domain match for `*.example.com` entries. */
function matchesHostPattern(hostname, port, pattern) {
  const needle = trim(pattern).toLowerCase().replace(/^\*\./, '');
  if (!needle) return false;
  const withPort = `${hostname}:${port}`;
  if (needle.includes(':')) return withPort === needle;
  if (hostname === needle) return true;
  return hostname.endsWith(`.${needle}`);
}

function toList(value) {
  if (Array.isArray(value)) return value.map((item) => trim(item).toLowerCase()).filter(Boolean);
  return trim(value)
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Build a policy from an env-ish object. Kept separate from the check function
 * so tests never have to touch `process.env`.
 *
 * - `BROWSER_PROXY_ALLOWED_HOSTS` — CSV. When non-empty this is an allow-LIST:
 *   everything else is refused. Use it to pin the browser to known-good sites.
 * - `BROWSER_PROXY_BLOCKED_HOSTS` — CSV, always enforced (parent-domain matches).
 * - `BROWSER_PROXY_ALLOW_PRIVATE` — `true` unlocks loopback/RFC1918 so you can
 *   browse services on this network. Off by default.
 */
/**
 * Both spellings are accepted on purpose. `lib/config.js` and `.env.example`
 * document `BROWSER_MAX_BYTES` / `BROWSER_FETCH_TIMEOUT_MS`; the proxy itself
 * historically read `BROWSER_PROXY_*`. Reading one name while advertising the
 * other is how "I raised the limit and nothing changed" happens, so either works
 * and the documented one wins.
 */
function firstNumber(env, names, fallback) {
  for (const name of names) {
    const value = Number(env[name]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return fallback;
}

export function policyFromEnv(env = process.env) {
  return {
    allow: toList(env.BROWSER_PROXY_ALLOWED_HOSTS),
    block: toList(env.BROWSER_PROXY_BLOCKED_HOSTS),
    allowPrivate: String(env.BROWSER_PROXY_ALLOW_PRIVATE || '').toLowerCase() === 'true',
    maxBytes: firstNumber(env, ['BROWSER_MAX_BYTES', 'BROWSER_PROXY_MAX_BYTES'], 8 * 1024 * 1024),
    // 图片/视频/音频/字体单独的天花板：文档 8MB 合理，媒体不是。截断半张 JPEG
    // 或半个 mp4 只会得到“打不开”，所以这一档给得更宽。
    mediaMaxBytes: firstNumber(env, ['BROWSER_MEDIA_MAX_BYTES', 'BROWSER_PROXY_MEDIA_MAX_BYTES'], 64 * 1024 * 1024),
    timeoutMs: firstNumber(env, ['BROWSER_FETCH_TIMEOUT_MS', 'BROWSER_PROXY_TIMEOUT_MS'], 15000),
    cookieJar: String(env.BROWSER_PROXY_COOKIE_JAR || 'true').toLowerCase() !== 'false',
    // 关掉它就回到“图片全 403”：防盗链的 CDN 只放行能报出来处页面的请求。
    forwardReferer: String(env.BROWSER_PROXY_FORWARD_REFERER || 'true').toLowerCase() !== 'false',
    // POST/PUT/PATCH/DELETE 默认开：现代站点大量接口只有 POST 形式（B 站的取票
    // `GenWebTicket`、心跳、掘金的 content_api），只代理 GET 的话播放器拿不到
    // 票据就一直转圈、SPA 的列表永远是空的。
    // 关掉它就退回 405 —— 这是「浏览器的写操作不离开这台机器」的唯一开关，
    // 因为它会把页面 Cookie 带着打到内网服务上（allowPrivate 开着的时侯尤其）。
    allowWrites: String(env.BROWSER_PROXY_ALLOW_WRITES || 'true').toLowerCase() !== 'false',
    // 请求体上限。表单/接口 JSON 远用不到这些，视频上传之类就靠它兜住内存。
    maxWriteBytes: firstNumber(env, ['BROWSER_PROXY_MAX_WRITE_BYTES', 'BROWSER_MAX_WRITE_BYTES'], 8 * 1024 * 1024),
    // 出网代理。`BROWSER_PROXY_UPSTREAM_URL` 一旦设定就固定一个地址，所有会话都走它、
    // 工具栏改不动；没设时允许每个浏览会话自己填一个（/browser 工具栏）。
    // `BROWSER_PROXY_USER_EGRESS=false` 连自己填也关掉，只留直连。
    allowUserEgress: String(env.BROWSER_PROXY_USER_EGRESS || 'true').toLowerCase() !== 'false',
    egressPin: trim(env.BROWSER_PROXY_UPSTREAM_URL),
    searchUrl: resolveSearchUrl(env.BROWSER_SEARCH_ENGINE || env.BROWSER_SEARCH_URL),
  };
}

/** Named engine or a literal `?q=` URL; unknown names fall back to the default. */
export function resolveSearchUrl(value) {
  const raw = trim(value);
  if (!raw) return DEFAULT_SEARCH_ENGINE;
  const named = SEARCH_ENGINES[raw.toLowerCase()];
  if (named) return named;
  if (/^https?:\/\//i.test(raw) && raw.includes('=')) return raw;
  return DEFAULT_SEARCH_ENGINE;
}

/**
 * Turn address-bar text into a fetchable URL string, or null when there is
 * nothing usable. Bare `example.com` becomes `https://example.com/`, and a
 * phrase that is not shaped like a host becomes a search.
 */
export function normalizeAddressInput(raw, options = {}) {
  const text = trim(raw);
  if (!text) return null;

  const schemeMatch = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(text);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    const rest = schemeMatch[2];
    // `scheme://…` — the only form where a colon is a protocol separator.
    if (rest.startsWith('//')) {
      const url = parseHttpUrl(text);
      return url ? url.toString() : null;
    }
    // `example.com:8080/x`: a dot in the prefix means it is a host, not a
    // scheme. Requiring this matters — without it a perfectly good port number
    // reads as scheme `example.com`, fails every check, and the input box dies.
    if (scheme.includes('.') || /^\d+$/.test(rest)) {
      const url = parseHttpUrl(`https://${text}`);
      return url ? url.toString() : null;
    }
    // Everything else (`javascript:`, `mailto:`, `data:`) is refused outright —
    // not searched, because searching for it is a weird answer to a wrong input.
    return null;
  }

  // Anything with whitespace, or no dot at all, is a search phrase.
  if (/\s/.test(text) || !/^[^\s/]+\.[^\s/]+/.test(text)) {
    const engine = trim(options.searchUrl) || DEFAULT_SEARCH_ENGINE;
    return `${engine}${encodeURIComponent(text)}`;
  }

  const candidate = parseHttpUrl(`https://${text}`);
  if (!candidate) return null;
  return candidate.toString();
}

/**
 * Parse a URL string, accepting only http(s), no embedded credentials, and a
 * real hostname. Returns null for anything else rather than throwing, so callers
 * can answer 400 and stay out of stack traces.
 */
export function parseHttpUrl(raw) {
  const text = trim(raw);
  if (!text) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  return url;
}

/**
 * The verdict the proxy route acts on.
 * @returns {{ok: true, url: URL} | {ok: false, reason: string}}
 */
export function checkTarget(raw, policy = {}) {
  const url = parseHttpUrl(raw);
  if (!url) return { ok: false, reason: 'bad_url' };

  // `URL` keeps the brackets on an IPv6 host (`[::1]`), and every pattern here is
  // written bare, so normalise once at the top rather than in each comparison.
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');

  if (policy.allow && policy.allow.length > 0) {
    const hit = policy.allow.some((pattern) => matchesHostPattern(hostname, port, pattern));
    if (!hit) return { ok: false, reason: 'host_not_allowed' };
  }
  if (policy.block?.some((pattern) => matchesHostPattern(hostname, port, pattern))) {
    return { ok: false, reason: 'host_blocked' };
  }
  if (policy.allowPrivate !== true && isPrivateHostname(hostname)) {
    return { ok: false, reason: 'private_address' };
  }
  // Never proxy ourselves: that would let a page loop into this app's own API.
  // A list, because one pattern is not enough — the guard used to know only the
  // container's bind address, so `http://127.0.0.1:3001/api/models` (the very same
  // socket behind a loopback alias) came back through the proxy as a 200.
  for (const pattern of toList(policy.selfHost)) {
    if (matchesHostPattern(hostname, port, pattern)) {
      return { ok: false, reason: 'self_reference' };
    }
  }
  return { ok: true, url, private: isPrivateHostname(hostname) };
}

export { ALLOWED_PROTOCOLS, SEARCH_ENGINES };
