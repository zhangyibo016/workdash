import { listMergeRequests } from '@/lib/gitlab/store';
import { jsonOk, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/gitlab/merge-requests?state=opened&role=reviewer&q=&limit=
 *
 * `role` is the relation of the token owner: author | assignee | reviewer.
 */
export const GET = handle(async (request) => {
  const { searchParams } = new URL(request.url);
  const rows = await listMergeRequests({
    state: searchParams.get('state') || '',
    role: searchParams.get('role') || '',
    q: searchParams.get('q') || '',
    limit: searchParams.get('limit'),
  });
  return jsonOk({ mergeRequests: rows });
});
