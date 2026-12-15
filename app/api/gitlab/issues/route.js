import { listIssues } from '@/lib/gitlab/store';
import { jsonOk, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/gitlab/issues?state=opened&role=assignee&q=&limit=
 */
export const GET = handle(async (request) => {
  const { searchParams } = new URL(request.url);
  const rows = await listIssues({
    state: searchParams.get('state') || '',
    role: searchParams.get('role') || '',
    q: searchParams.get('q') || '',
    limit: searchParams.get('limit'),
  });
  return jsonOk({ issues: rows });
});
