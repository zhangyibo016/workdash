/**
 * lib/browser/docReferer.js — the page each browsing session is looking at.
 *
 * Hotlink-protecting CDNs (`cdnfile.sspai.com`, `*.byteimg.com`, …) answer 403
 * to a request that cannot name the page it came from. The proxy is the one
 * fetching, so unless it cites something every image on those sites comes back
 * broken while the page itself looks fine — a silent failure, the worst kind.
 *
 * What gets cited follows the referrer rules the page itself declares, which is
 * also what a browser does. The default (`strict-origin-when-cross-origin`) is
 * the reason both halves of this exist: the full document URL to the site's own
 * hosts, and only the origin to everybody else. A third-party analytics pixel
 * learns `https://juejin.cn/`, never `https://juejin.cn/<someone's article>`.
 */

const ENTRY_TTL_MS = 60 * 60 * 1000;
const MAX_SESSIONS = 200;

/** A page with no declared policy behaves like a modern browser's default. */
const DEFAULT_POLICY = 'strict-origin-when-cross-origin';

const store = new Map();

/**
 * Two hostnames are "the same site" when they share a registrable domain.
 * Without a public-suffix list the honest approximation is the last two labels,
 * one more where the tail is a known two-part suffix (`co.uk`, `com.cn`).
 * Getting this wrong only ever withholds a referer, so the failure mode is one
 * more site showing no images — never a leak.
 */
const TWO_PART_TAILS = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'in']);

export function siteKey(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) return '';
  if (!host.includes('.') || /^[0-9.]+$/.test(host) || host.includes(':')) return host;
  const labels = host.split('.');
  let take = 2;
  if (labels.length >= 3) {
    const tld = labels[labels.length - 1];
    const second = labels[labels.length - 2];
    if (tld.length === 2 && TWO_PART_TAILS.has(second)) take = 3;
  }
  return labels.slice(-take).join('.');
}

export function sameSite(a, b) {
  const ka = siteKey(a);
  const kb = siteKey(b);
  return Boolean(ka) && ka === kb;
}

/** `Referrer-Policy` header or `default`, normalised to one of the eight keywords. */
export function normalizeReferrerPolicy(value) {
  const raw = String(value || '')
    .split(',')
    .pop()
    .trim()
    .toLowerCase();
  const known = new Set([
    'no-referrer',
    'no-referrer-when-downgrade',
    'same-origin',
    'origin',
    'strict-origin',
    'origin-when-cross-origin',
    'strict-origin-when-cross-origin',
    'unsafe-url',
  ]);
  return known.has(raw) ? raw : DEFAULT_POLICY;
}

/**
 * Called when a document is served to the frame. `policy` is the response's
 * `Referrer-Policy`, so the page decides how much of its address travels.
 */
export function noteDocument(session, url, policy = '') {
  if (!session) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
  store.set(session, {
    url: parsed.origin + parsed.pathname + parsed.search,
    origin: parsed.origin,
    secure: parsed.protocol === 'https:',
    policy: normalizeReferrerPolicy(policy),
    at: Date.now(),
  });
  // Bounded and oldest-first: ids come from clients, and a long-lived container
  // should not keep every address anyone has ever browsed.
  while (store.size > MAX_SESSIONS) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

/**
 * The `Referer` to send for `targetUrl` under `session`, or '' when the page
 * asked for none. Downgrades are honoured: `strict-origin*` policies send
 * nothing at all when an https page would leak its address over http.
 */
export function refererFor(session, targetUrl) {
  if (!session) return '';
  const entry = store.get(session);
  if (!entry) return '';
  if (Date.now() - entry.at > ENTRY_TTL_MS) {
    store.delete(session);
    return '';
  }
  let target;
  try {
    target = new URL(targetUrl);
  } catch {
    return '';
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return '';

  let docHost;
  try {
    docHost = new URL(entry.url).hostname;
  } catch {
    return '';
  }
  const same = sameSite(docHost, target.hostname);
  if (entry.policy === 'no-referrer') return '';
  // 降级要沉默的策略：`strict-origin*` 和老默认的 `no-referrer-when-downgrade`。
  // https 页面的地址不该顺着一条 http 请求原样送出去。
  const downgraded = entry.secure && target.protocol === 'http:';
  if (downgraded && (entry.policy.startsWith('strict-origin') || entry.policy === 'no-referrer-when-downgrade')) {
    return '';
  }

  if (same) {
    if (entry.policy === 'strict-origin' || entry.policy === 'same-origin') {
      return entry.policy === 'same-origin' ? entry.url : entry.origin + '/';
    }
    if (entry.policy === 'origin') return entry.origin + '/';
    return entry.url;
  }
  switch (entry.policy) {
    case 'same-origin':
    case 'strict-origin':
      return '';
    case 'no-referrer-when-downgrade':
    case 'unsafe-url':
      return entry.url;
    case 'origin':
    case 'origin-when-cross-origin':
    case 'strict-origin-when-cross-origin':
    default:
      // `origin-when-cross-origin` 的名字就是这个意思：跨站只留 origin。
      return entry.origin + '/';
  }
}

export function _resetForTests() {
  store.clear();
}
