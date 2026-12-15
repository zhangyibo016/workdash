import { listTodos, markTodosRead } from '@/lib/gitlab/store';
import { jsonOk, jsonError, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/gitlab/todos?state=pending|done&q=&limit= */
export const GET = handle(async (request) => {
  const { searchParams } = new URL(request.url);
  const rows = await listTodos({
    state: searchParams.get('state') || 'pending',
    q: searchParams.get('q') || '',
    limit: searchParams.get('limit'),
  });
  return jsonOk({ todos: rows });
});

/** POST /api/gitlab/todos { ids?: number[], all?: boolean } — mark read in WorkDash. */
export const POST = handle(async (request) => {
  const body = await request.json().catch(() => ({}));
  if (!body || (body.all !== true && !Array.isArray(body.ids))) {
    return jsonError('Provide { ids: number[] } or { all: true }', 400);
  }
  const updated = await markTodosRead({ ids: body.ids || [], all: body.all === true });
  return jsonOk({ updated });
});
