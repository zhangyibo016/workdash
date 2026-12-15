import { runGitlabSync } from '@/lib/gitlab/sync';
import { gitlabConfigured } from '@/lib/gitlab/config';
import { jsonOk, jsonError, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/gitlab/sync — run one mirror cycle now (the panel's "刷新" button).
 *
 * Body: { historyDays?: number } (default 30). Concurrent calls are skipped by
 * the runner, so a double-click cannot start two cycles.
 */
export const POST = handle(async (request) => {
  if (!gitlabConfigured()) {
    return jsonError('GitLab is not configured (set GITLAB_URL + GITLAB_TOKEN)', 503);
  }
  const body = await request.json().catch(() => ({}));
  const historyDays = Number.parseInt(body?.historyDays, 10);
  const result = await runGitlabSync({
    trigger: 'manual',
    historyDays: Number.isFinite(historyDays) && historyDays > 0 ? historyDays : 30,
  });
  if (result.skipped) return jsonOk(result);
  return jsonOk(result);
});
