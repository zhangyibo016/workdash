/**
 * lib/browser/errorPage.js — what the browser says when it cannot show a page.
 *
 * Two readers, one copy table. The toolbar banner (`BrowserClient`) reads
 * `ERROR_COPY` for a short inline line; the iframe needs more, because the frame
 * is showing our JSON: `{"ok":false,"error":"upstream_unreachable"}` as a document
 * is indistinguishable from a broken browser. People read that and report "the
 * browser does not work", when the container simply could not reach the site.
 * So a navigation gets a real page.
 *
 * Negotiation matters as much as the prose: only a top-level frame navigation wants
 * HTML. `Sec-Fetch-Mode: navigate` is exactly that signal, and it is what lets the
 * injected shim's `fetch`/XHR calls and `curl` keep getting JSON to inspect — a
 * blanket HTML error would break every script that reads `response.json()`. Requests
 * that predate `Sec-Fetch-*` fall back to an `Accept: text/html` check.
 */

/** One line per failure reason, used by both the banner and the page. */
const ERROR_COPY = {
  bad_url: 'That is not a fetchable http(s) address.',
  bad_token: 'This address is not a valid proxy target.',
  host_not_allowed: 'The host is not in BROWSER_PROXY_ALLOWED_HOSTS.',
  host_blocked: 'The host is listed in BROWSER_PROXY_BLOCKED_HOSTS.',
  private_address:
    'Private and loopback addresses are blocked. Set BROWSER_PROXY_ALLOW_PRIVATE=true to browse this network.',
  self_reference: 'The dashboard cannot browse itself.',
  too_many_redirects: 'Too many redirects.',
  too_large: 'The response is larger than the proxy size cap.',
  upstream_timeout: 'The site did not answer in time.',
  upstream_unreachable: 'The site could not be reached from this container.',
  bad_redirect: 'The site sent an invalid redirect.',
  method_not_supported: 'Writes (POST/PUT/PATCH/DELETE) are switched off on this deployment, so this page could not submit.',
  body_too_large: 'The page tried to send a request body larger than the proxy allows.',
  egress_unreachable: 'The egress proxy set in the toolbar could not be reached, so no request left this container.',
  egress_unavailable: 'This build has no proxy support (the undici package is missing), so an egress proxy cannot be used.',
  browser_disabled: 'The embedded browser is switched off (BROWSER_ENABLED=false).',
  upstream_status: 'The site itself answered with an error.',
};

/** What to do about it, in the order that usually works. */
const ERROR_TIPS = {
  upstream_unreachable: [
    'This container made the connection, not your browser — so check its DNS and egress first.',
    'Use <strong>Direct</strong> on the tab, or the open-in-new-tab button, to let your browser fetch it instead.',
  ],
  private_address: [
    'Set <code>BROWSER_PROXY_ALLOW_PRIVATE=true</code> in <code>.env</code> if you mean to browse services on this network.',
    'Keep <code>BROWSER_PROXY_BLOCKED_HOSTS</code> around anything you do not want readable.',
  ],
  host_not_allowed: [
    'This deployment pins the proxy to a list. Add the host to <code>BROWSER_PROXY_ALLOWED_HOSTS</code> and rebuild.',
  ],
  host_blocked: ['The host is explicitly denied. Remove it from <code>BROWSER_PROXY_BLOCKED_HOSTS</code> if that was deliberate.'],
  self_reference: [
    'Browsing this dashboard through its own proxy is refused on purpose — it would let a page loop into the app’s own API.',
    'Open the dashboard in a second real browser tab if you need to compare.',
  ],
  upstream_timeout: [
    'The site answered slowly enough to hit <code>BROWSER_FETCH_TIMEOUT_MS</code>; raise it, or try again.',
    'If the toolbar has an <strong>egress proxy</strong> set, this means the proxy answered the connection and the site behind it did not — that hop was tried and is not the broken part.',
  ],
  too_large: [
    'Raise <code>BROWSER_MAX_BYTES</code> (documents) or <code>BROWSER_MEDIA_MAX_BYTES</code> (images, video, audio, fonts), or open the file in a real tab — big downloads are better unproxied.',
  ],
  too_many_redirects: [
    'Loops usually mean a login wall or a cookie the proxy is not carrying; try <strong>Direct</strong>.',
  ],
  bad_token: ['Reload the tab. Stale proxy URLs survive in old tabs and bookmarks.'],
  method_not_supported: [
    'Writes are proxied by default; this deployment turned them off with <code>BROWSER_PROXY_ALLOW_WRITES=false</code>, so logins, form submits and API calls that use POST stop here.',
    'Turn it back on if you browse sites that need to sign in — but note a page can then write to any address the policy allows, including internal ones when <code>BROWSER_PROXY_ALLOW_PRIVATE=true</code>.',
    'For a page you only need to look at, <strong>Direct</strong> mode or the open-in-new-tab button still work.',
  ],
  body_too_large: [
    'Uploads are capped by <code>BROWSER_PROXY_MAX_WRITE_BYTES</code> (8 MB by default) because the proxy holds the body in memory to replay it after redirects.',
    'Large uploads belong outside the embedded browser: use the open-in-new-tab button and do it in a real tab.',
  ],
  egress_unreachable: [
    'Nothing was dialed: this container could not connect to the address in the toolbar’s <strong>egress proxy</strong> field. The site itself was never contacted.',
    'Inside the container <code>127.0.0.1</code> is the container, not your machine — a proxy running on the host is usually <code>http://host.docker.internal:7890</code>. Empty the field to go direct again.',
  ],
  egress_unavailable: [
    'The proxy hop uses the <code>undici</code> package: Node’s built-in fetch refuses a dispatcher it did not create, so the browser falls back to direct connections until <code>pnpm add undici</code> has been installed into the image.',
  ],
  upstream_status: [
    'The proxy carried the request and got this back, so it is the site refusing, not the dashboard failing.',
    'Services behind a Host or CSRF allowlist often reject a request that comes from a container: check what they consider a valid hostname, or open the page in a real browser tab.',
  ],
};

const GENERIC_TIPS = [
  'Toggle <strong>Proxy</strong>/<strong>Direct</strong> on the tab, or open the address in a real browser tab.',
];

/**
 * Node tells us *why* the socket failed, and the three cases that matter look
 * identical to the user (“the site will not open”). Turning the errno into a
 * sentence is the difference between retrying and fixing: a service on a plain
 * HTTP port needs `http://`, not a different browser.
 */
function connectionTip(detail, target) {
  const code = String(detail || '');
  if (!code) return null;
  // An `https://` address that never connected is very often a plain-HTTP
  // service the address bar guessed wrong, so the alternative is offered for
  // every connect-level failure, not just the TLS-shaped ones.
  let plaintext = '';
  try {
    const url = new URL(target);
    if (url.protocol === 'https:') {
      plaintext = `http://${url.host}${url.pathname === '/' ? '' : url.pathname}${url.search}`;
    }
  } catch {
    /* target unparseable: nothing to suggest */
  }
  const tryPlain = plaintext ? ` If this is a plain-HTTP service, use <code>${escapeHtml(plaintext)}</code>.` : '';

  if (/E?CONNREFUSED/i.test(code)) {
    return `Nothing is listening on that port (<code>${escapeHtml(code)}</code>). Check the service is up, and the port.${tryPlain}`;
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(code)) {
    return `The name did not resolve inside this container (<code>${escapeHtml(code)}</code>). It may need <code>extra_hosts</code>, a DNS entry, or a <code>.local</code>/<code>.internal</code> address.`;
  }
  if (/SSL|TLS|certificate|wrong version number|decoding failure|record layer/i.test(code)) {
    return `The port answered, but not with TLS (<code>${escapeHtml(code)}</code>). Most self-hosted services speak plain HTTP.${tryPlain || ' Check the scheme.'}`;
  }
  if (/TIMEOUT/i.test(code)) {
    return `The address was resolved but the connection never completed (<code>${escapeHtml(code)}</code>) — a firewall, a port that is not open to this network, or a host that only answers on the other address family.${tryPlain}`;
  }
  return `The connection failed with <code>${escapeHtml(code)}</code>.${tryPlain}`;
}

/**
 * A site's error body is data, not layout. Flattened and capped, it goes on the
 * page as what the site actually said — which is the difference between "the
 * browser is broken" and "this service rejected the request".
 */
export function siteErrorSnippet(value, limit = 300) {
  const flat = String(value === null || value === undefined ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, limit)}…`;
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Should this failure be a document? Only for top-level frame navigations;
 * everything else stays machine-readable JSON.
 * @param {Request} request
 */
export function wantsHtmlDocument(request) {
  const headers = request?.headers;
  if (!headers?.get) return false;
  const mode = headers.get('sec-fetch-mode');
  if (mode) return mode === 'navigate';
  const accept = headers.get('accept') || '';
  return /text\/html|application\/xhtml\+xml/i.test(accept);
}

/** The in-frame page. `target` is echoed escaped: it can carry anything typed. */
export function errorPageHtml({ reason, status, target, extra = {} }) {
  const message = ERROR_COPY[reason] || 'The proxy could not load this page.';
  const tips = [...(ERROR_TIPS[reason] || GENERIC_TIPS)];
  // The errno-specific advice goes first: it is the one line that says what to do.
  const hint = connectionTip(extra.detail, target);
  if (hint) tips.unshift(hint);
  const details = Object.entries(extra)
    .filter(([key]) => key !== 'ok' && key !== 'error')
    .map(([key, value]) => `${escapeHtml(key)}: ${escapeHtml(value)}`)
    .join(' · ');

  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    `<title>WorkDash browser — ${escapeHtml(reason)}</title>`,
    '<style>',
    'body{margin:0;padding:40px 24px;background:#faf9f8;color:#1c1b1a;',
    'font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}',
    'main{max-width:34rem;margin:0 auto}',
    'h1{margin:0 0 .5rem;font-size:1.1rem;font-weight:650}',
    'p{margin:.55rem 0}',
    'ul{margin:.7rem 0;padding-left:1.15rem}li{margin:.3rem 0}',
    'code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:#eceae8;',
    'padding:2px 5px;border-radius:4px;overflow-wrap:anywhere}',
    '.muted{color:#6b6862;font-size:.82rem}',
    '.tried{border-left:3px solid #d6d2cc;padding-left:.7rem}',
    '@media(prefers-color-scheme:dark){body{background:#1c1b1a;color:#e6e3df}',
    'code{background:#2e2c2a}.tried{border-color:#4a4744}.muted{color:#a3a09a}}',
    '</style></head><body><main>',
    `<h1>${escapeHtml(message)}</h1>`,
    `<p class="tried">${escapeHtml(target || 'this address')}</p>`,
    details ? `<p class="muted">${details}</p>` : '',
    `<ul>${tips.map((tip) => `<li>${tip}</li>`).join('')}</ul>`,
    `<p class="muted">WorkDash embedded browser · status ${escapeHtml(status)} · reason <code>${escapeHtml(
      reason,
    )}</code></p>`,
    '</main></body></html>',
  ]
    .filter(Boolean)
    .join('');
}

/**
 * One entry point for every failure the proxy generates itself — as opposed to an
 * upstream's own error page, which is passed through untouched.
 *
 * @param {string} reason
 * @param {number} status
 * @param {{request?: Request, target?: string, extra?: Object}} [options]
 */
export function errorResponse(reason, status = 400, options = {}) {
  const { request, target = '', extra = {} } = options;
  // `x-browser-error` names the failure even on a HEAD, whose body the transport
  // strips — the toolbar banner reads it after probing with HEAD.
  const headers = {
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
    'x-browser-error': reason,
  };

  if (wantsHtmlDocument(request)) {
    return new Response(errorPageHtml({ reason, status, target, extra }), {
      status,
      headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer' },
    });
  }

  return new Response(JSON.stringify({ ok: false, error: reason, ...extra }), {
    status,
    headers: { ...headers, 'content-type': 'application/json' },
  });
}

export { ERROR_COPY, ERROR_TIPS, escapeHtml };
