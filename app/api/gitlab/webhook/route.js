import { gitlabConfig } from '@/lib/gitlab/config';
import { normalizeWebhook, secretMatches } from '@/lib/gitlab/webhook';
import { ingestWebhookEvent, dispatchPendingNotifications } from '@/lib/gitlab/sync';
import { jsonOk, jsonError, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/gitlab/webhook — GitLab project/system webhook receiver.
 *
 * Requires the `X-Gitlab-Token` header to match GITLAB_WEBHOOK_SECRET and does
 * nothing when that secret is unset. The event lands in the normal feed and
 * rides the same notification pass as polled events.
 *
 * Payload mapping lives in lib/gitlab/webhook.js (unit-tested there).
 */
export const POST = handle(async (request) => {
  const secret = gitlabConfig().webhookSecret;
  if (!secret) {
    return jsonError('Webhook receiver is disabled (set GITLAB_WEBHOOK_SECRET)', 503);
  }

  if (!secretMatches(secret, request.headers.get('x-gitlab-token') || '')) {
    return jsonError('Unauthorized', 401);
  }

  const payload = await request.json().catch(() => null);
  if (!payload || typeof payload !== 'object') {
    return jsonError('Invalid JSON body', 400);
  }

  const event = normalizeWebhook(payload);
  const id = await ingestWebhookEvent(event);
  const notified = await dispatchPendingNotifications();
  return jsonOk({
    ok: true,
    id,
    notified,
    kind: payload.object_kind || payload.event_name || 'unknown',
  });
});
