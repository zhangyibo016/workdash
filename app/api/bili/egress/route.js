/**
 * app/api/bili/egress/route.js — read / flip the bili client's egress mode.
 * GET  → { mode: 'proxy' | 'direct' }
 * POST { mode } → { mode }
 * State is process-local (see lib/bili/egress.js); flips are instant and
 * survive until the container restarts, then fall back to the default.
 */

import { getBiliEgress, setBiliEgress } from '@/lib/bili/egress';

export const dynamic = 'force-dynamic';

export async function GET() {
  return Response.json({ mode: getBiliEgress() });
}

export async function POST(request) {
  let body = '';
  try {
    body = await request.text();
    const parsed = JSON.parse(body || '{}');
    const mode = setBiliEgress(parsed.mode);
    return Response.json({ mode });
  } catch {
    return Response.json({ error: 'bad_request' }, { status: 400 });
  }
}
