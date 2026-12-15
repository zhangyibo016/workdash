import { listProjects } from '@/lib/gitlab/store';
import { jsonOk, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/gitlab/projects?q=&limit= */
export const GET = handle(async (request) => {
  const { searchParams } = new URL(request.url);
  const rows = await listProjects({
    q: searchParams.get('q') || '',
    limit: searchParams.get('limit'),
  });
  return jsonOk({ projects: rows });
});
