import { listPipelines } from '@/lib/gitlab/store';
import { jsonOk, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** GET /api/gitlab/pipelines?project=&status=&limit= */
export const GET = handle(async (request) => {
  const { searchParams } = new URL(request.url);
  const rows = await listPipelines({
    projectId: searchParams.get('project') || '',
    status: searchParams.get('status') || '',
    limit: searchParams.get('limit'),
  });
  return jsonOk({ pipelines: rows });
});
