/**
 * app/api/browser/[...path]/route.js — the /browser page's upstream fetch.
 *
 * URL shape: `/api/browser/<session>/<originToken>/<upstream path>?<query>`.
 * Everything interesting lives in lib/browser/proxyHandler.js; this file only
 * adapts Next's route contract to it and keeps the route dynamic so a proxied
 * document is never served from a build-time or ISR cache.
 *
 * A catch-all is the only segment shape that works: the upstream path has
 * arbitrary depth, and `<base href>` resolution depends on keeping that depth
 * visible in the URL rather than flattening it into one encoded parameter.
 */

import { handleProxyRequest } from '@/lib/browser/proxyHandler';
import config from '@/lib/config';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * `BROWSER_ENABLED=false` is a kill switch for deployments that should not run a
 * proxy at all. Checked here rather than in the handler so the page can use the
 * same flag, and so the refusal happens before anything is parsed.
 */
function disabled() {
  if (config.browserEnabled) return null;
  return Response.json(
    { error: 'browser_disabled', message: 'BROWSER_ENABLED=false' },
    {
      status: 403,
      headers: {
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex, nofollow',
      },
    },
  );
}

export async function GET(request) {
  return disabled() || handleProxyRequest({ request });
}

/**
 * HEAD goes through the identical path — same host checks, same per-hop redirect
 * validation — because an unchecked HEAD is still an SSRF primitive even though
 * it has no body.
 */
export async function HEAD(request) {
  return disabled() || handleProxyRequest({ request });
}

/**
 * Write methods. They go through the same handler as GET — same host checks, same
 * per-hop redirect validation, same cookie jar — because most of a modern site's
 * API surface *is* POST: Bilibili's player cannot fetch its CDN ticket, a login
 * form cannot submit, and a SPA feed cannot load anything without them.
 *
 * `BROWSER_PROXY_ALLOW_WRITES=false` turns them back into a 405 with a readable
 * error page, and these exports still exist in that case: an unexported method
 * gets Next's empty 405, which blanks the frame instead of saying why.
 */
export const POST = proxyWrite;
export const PUT = proxyWrite;
export const PATCH = proxyWrite;
export const DELETE = proxyWrite;

function proxyWrite(request) {
  return disabled() || handleProxyRequest({ request });
}
