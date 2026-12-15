/**
 * app/api/bili/stream/route.js — media proxy for Bilibili CDN hosts.
 * GET /api/bili/stream?url=<encoded>
 *
 * Video segments and cover images are served from bilivideo.com/hdslb.com and
 * refuse requests without a bilibili Referer, and the browser cannot add one
 * cross-origin — so the dashboard relays them. Range headers are forwarded so
 * <video> seeking works; only whitelisted hosts are accepted (this endpoint is
 * otherwise an open proxy waiting to happen).
 */

import { isBiliMediaUrl } from '@/lib/bili/client';
import { biliFetch } from '@/lib/bili/egress';

export const dynamic = 'force-dynamic';

const PASS_HEADERS = ['range', 'if-none-match', 'if-modified-since'];

export async function GET(request) {
  const raw = new URL(request.url).searchParams.get('url') || '';
  if (!isBiliMediaUrl(raw)) {
    return Response.json({ error: 'blocked_host' }, { status: 400 });
  }

  const headers = {
    'user-agent':
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    referer: 'https://www.bilibili.com/',
  };
  for (const name of PASS_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }

  let upstream;
  try {
    upstream = await biliFetch(raw, { headers, cache: 'no-store' });
  } catch (error) {
    return Response.json({ error: 'upstream_failed', message: String(error) }, { status: 502 });
  }

  const responseHeaders = new Headers();
  for (const name of [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified',
    'cache-control',
  ]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  if (!responseHeaders.has('accept-ranges')) responseHeaders.set('accept-ranges', 'bytes');
  // Covers are immutable enough to cache; segments carry upstream cache headers.
  responseHeaders.set('access-control-allow-origin', new URL(request.url).origin);

  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
