/**
 * lib/bili/client.js — server-side Bilibili client.
 *
 * The embedded browser cannot play Bilibili: the site's risk-control system
 * answers the playurl API with a v_voucher (human-verification challenge) that
 * cannot complete inside the proxy sandbox. Called server-side with a warmed
 * cookie (buvid3) and a wbi signature, the same APIs answer normally — verified
 * against live endpoints before this module existed.
 *
 * State kept in module scope (per container process):
 *   - a tiny cookie store (buvid3 etc.), warmed from the homepage once,
 *   - the wbi img/sub key pair, cached for an hour.
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

import { biliFetch } from './egress.js';

/** Cookie name -> value, shared by every dashboard user (Bilibili does not
 *  require login for search/play, so one anonymous jar is enough). */
const jar = new Map();

let jarWarmed = false;
let jarWarmPromise = null;

/** wbi key cache: { mixin, expires } */
let wbiCache = null;
const WBI_TTL_MS = 60 * 60 * 1000;

/**
 * Mixin-key permutation table from the public wbi documentation. Reorders
 * img_key + sub_key, then truncates to 32 chars.
 */
const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
  28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25,
  54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

function baseHeaders(referer) {
  return {
    'user-agent': UA,
    referer: referer || 'https://www.bilibili.com/',
    'accept-language': 'zh-CN,zh;q=0.9',
  };
}

/** Merge a response's Set-Cookie headers into the shared jar. */
function absorbCookies(res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const cookie of list) {
    const [pair] = cookie.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return list.length;
}

/**
 * Ask Bilibili's own fingerprint endpoint for a buvid3/buvid4 pair. The
 * homepage usually sets both, but when it answers through a flagged egress IP
 * (the VPS tunnel, typically) it can skip Set-Cookie entirely — then every
 * `x/web-interface/view` call comes back 412 even though search still works.
 * finger/spi answers without cookies and hands out a fresh pair.
 */
async function fetchBuvid() {
  const res = await biliFetch('https://api.bilibili.com/x/frontend/finger/spi', {
    headers: baseHeaders(),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`bili upstream ${res.status} for api.bilibili.com`);
  const data = (await res.json())?.data || {};
  if (data.b_3) jar.set('buvid3', data.b_3);
  if (data.b_4) jar.set('buvid4', data.b_4);
}

/**
 * Fetch www.bilibili.com once so the jar holds buvid3/buvid4 — without them
 * the search and playurl APIs return empty or risk-controlled answers.
 *
 * `force` drops the current jar first; used when Bilibili answers 412 (risk
 * control), because a buvid3 that got flagged stays flagged for its lifetime.
 * The jar is only marked warm once buvid3 is actually in hand, so a failed
 * warm-up retries on the next call instead of poisoning the process forever.
 */
async function warmJar({ force = false } = {}) {
  if (jarWarmed && !force) return;
  if (jarWarmPromise) return jarWarmPromise;
  jarWarmPromise = (async () => {
    if (force) {
      jar.clear();
      jarWarmed = false;
    }
    try {
      const res = await biliFetch('https://www.bilibili.com/', {
        headers: baseHeaders(),
        redirect: 'follow',
      });
      if (res.ok) absorbCookies(res);
    } catch {
      /* network hiccup: finger/spi below still gets us a buvid3 */
    }
    if (!jar.has('buvid3')) await fetchBuvid();
    if (!jar.has('buvid3')) throw new Error('bili cookie jar: no buvid3');
    jarWarmed = true;
  })().finally(() => {
    jarWarmPromise = null;
  });
  return jarWarmPromise;
}

function cookieHeader() {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** GET JSON from the Bilibili API with cookies + browser-ish headers. */
export async function biliGetJson(url, referer) {
  await warmJar();
  const send = () =>
    biliFetch(url, {
      headers: { ...baseHeaders(referer), cookie: cookieHeader() },
      cache: 'no-store',
    });
  let res = await send();
  // 412/403 here is Bilibili's WAF, not the API: the usual cause is a buvid3
  // that no longer passes risk control. Re-warm the jar once and replay.
  if (res.status === 412 || res.status === 403) {
    await warmJar({ force: true });
    res = await send();
  }
  if (!res.ok) {
    throw new Error(`bili upstream ${res.status} for ${new URL(url).host}`);
  }
  return res.json();
}

async function wbiMixin() {
  if (wbiCache && wbiCache.expires > Date.now()) return wbiCache.mixin;
  const nav = await biliGetJson('https://api.bilibili.com/x/web-interface/nav');
  const img = nav?.data?.wbi_img?.img_url || '';
  const sub = nav?.data?.wbi_img?.sub_url || '';
  const imgKey = img.rsplit ? img.rsplit('/', 1)[1].split('.')[0] : img.split('/').pop().split('.')[0];
  const subKey = sub.split('/').pop().split('.')[0];
  if (!imgKey || !subKey) throw new Error('bili nav missing wbi keys');
  const mixin = MIXIN_TAB.map((i) => (imgKey + subKey)[i]).join('').slice(0, 32);
  wbiCache = { mixin, expires: Date.now() + WBI_TTL_MS };
  return mixin;
}

/**
 * Sign a parameter object with wbi and return the full query string
 * (`...&wts=...&w_rid=...`) ready to append to a /wbi/ endpoint.
 */
export async function wbiQuery(params) {
  const mixin = await wbiMixin();
  const signed = { ...params, wts: Math.floor(Date.now() / 1000) };
  const query = Object.keys(signed)
    .sort()
    .map((key) => {
      const value = String(signed[key]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');
  const crypto = await import('node:crypto');
  const wRid = crypto.createHash('md5').update(query + mixin).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

/** Hosts a proxied media stream may come from (CDN + covers). */
const MEDIA_HOSTS = /(\.|^)(bilivideo\.com|bilivideo\.cn|akamaized\.net|hdslb\.com)$/i;

export function isBiliMediaUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    if (url.username || url.password) return false;
    return MEDIA_HOSTS.test(url.hostname);
  } catch {
    return false;
  }
}
