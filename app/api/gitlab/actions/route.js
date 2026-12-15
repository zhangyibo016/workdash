import { gitlabActionsAllowed } from '@/lib/gitlab/config';
import { performPipelineAction } from '@/lib/gitlab/sync';
import { jsonOk, jsonError, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ACTIONS = new Set(['retry', 'cancel', 'run']);

/**
 * POST /api/gitlab/actions — the only place WorkDash writes to GitLab.
 *
 * Body: { action: 'retry'|'cancel'|'run', projectId, pipelineId?, ref? }
 * Disabled unless GITLAB_ALLOW_ACTIONS=true, so a read-only mirror stays
 * read-only by default.
 */
export const POST = handle(async (request) => {
  if (!gitlabActionsAllowed()) {
    return jsonError('Pipeline actions are disabled (set GITLAB_ALLOW_ACTIONS=true)', 403);
  }

  const body = await request.json().catch(() => ({}));
  const action = String(body?.action || '');
  const projectId = Number.parseInt(body?.projectId, 10);
  const pipelineId = Number.parseInt(body?.pipelineId, 10);

  if (!ACTIONS.has(action)) {
    return jsonError(`Unknown action "${action}". Use retry | cancel | run.`, 400);
  }
  if (!Number.isFinite(projectId)) {
    return jsonError('projectId is required', 400);
  }
  if (action !== 'run' && !Number.isFinite(pipelineId)) {
    return jsonError(`${action} requires pipelineId`, 400);
  }
  if (action === 'run' && !body?.ref) {
    return jsonError('run requires ref', 400);
  }

  const result = await performPipelineAction({
    action,
    projectId,
    pipelineId,
    ref: body?.ref,
  });
  return jsonOk({
    ok: true,
    action: result.action,
    pipeline: result.pipeline
      ? { id: result.pipeline.id, status: result.pipeline.status, webUrl: result.pipeline.web_url }
      : null,
  });
});
