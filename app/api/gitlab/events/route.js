import { listEvents, markEventsRead } from '@/lib/gitlab/store';
import { jsonOk, jsonError, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/gitlab/events?unread=1&limit= — the activity / notification feed. */
export const GET = handle(async (request) => {
  const { searchParams } = new URL(request.url);
  const rows = await listEvents({
    unreadOnly: searchParams.get('unread') === '1',
    limit: searchParams.get('limit'),
  });
  return jsonOk({ events: rows });
});

/** POST /api/gitlab/events { ids?: number[], all?: boolean } — mark read in WorkDash. */
export const POST = handle(async (request) => {
  const body = await request.json().catch(() => ({}));
  if (!body || (body.all !== true && !Array.isArray(body.ids))) {
    return jsonError('Provide { ids: number[] } or { all: true }', 400);
  }
  const updated = await markEventsRead({ ids: body.ids || [], all: body.all === true });
  return jsonOk({ updated });
});
