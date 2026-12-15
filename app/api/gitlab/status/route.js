import { gitlabConfig, gitlabConfigured, gitlabActionsAllowed } from '@/lib/gitlab/config';
import { getCurrentUser } from '@/lib/gitlab/client';
import { readLastSync, readStoredUser, getInMemoryStatus } from '@/lib/gitlab/sync';
import { jsonOk, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/gitlab/status — connection health for the panel's settings row.
 *
 * `?probe=1` additionally calls GitLab right now to verify the token is still
 * valid and report who it belongs to; without it the route answers from the
 * mirror + last-sync record and never touches the network.
 */
export const GET = handle(async (request) => {
  const cfg = gitlabConfig();
  const { searchParams } = new URL(request.url);
  const configured = gitlabConfigured();

  let probe = null;
  if (searchParams.get('probe') === '1' && configured) {
    try {
      const user = await getCurrentUser();
      probe = { ok: true, user: { id: user.id, username: user.username, name: user.name } };
    } catch (error) {
      probe = { ok: false, error: error?.message || String(error), status: error?.status || 0 };
    }
  }

  const [lastSync, user] = await Promise.all([readLastSync(), readStoredUser()]);

  return jsonOk({
    configured,
    url: cfg.url,
    tokenConfigured: Boolean(cfg.token),
    actionsAllowed: gitlabActionsAllowed(),
    notify: cfg.notify,
    webhookConfigured: Boolean(cfg.webhookSecret),
    pollIntervalMs: cfg.pollIntervalMs,
    maxProjects: cfg.maxProjects,
    user,
    lastSync,
    live: getInMemoryStatus(),
    probe,
  });
});
