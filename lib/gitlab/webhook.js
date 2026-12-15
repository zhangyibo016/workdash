/**
 * lib/gitlab/webhook.js — inbound GitLab webhook handling.
 *
 * Kept out of the route so it is unit-testable: the payload → event mapping is
 * the part with real branching, and a wrong mapping shows up as a silently
 * empty feed rather than an error.
 *
 * The event shape matches the columns of `gitlab_events` (see migration
 * 0008_gitlab_tables) so lib/gitlab/sync.js can ingest it without a special
 * case.
 */

import { timingSafeEqual } from 'node:crypto';

/** Constant-time compare that tolerates different-length inputs. */
export function secretMatches(expected, provided) {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function branchName(ref) {
  return String(ref || '').replace('refs/heads/', '');
}

/**
 * Map a GitLab webhook payload onto the mirror's event shape.
 * Unknown kinds still land in the feed as a generic entry so nothing is lost.
 *
 * @param {Record<string, any>} payload
 * @returns {{
 *   actionName: string, targetType: string|null, targetIid?: number|null,
 *   title: string|null, noteBody?: string|null, projectId?: number|null,
 *   authorUsername?: string|null, authorName?: string|null, webUrl?: string|null,
 * }}
 */
export function normalizeWebhook(payload) {
  const kind = payload?.object_kind || payload?.event_name || 'unknown';
  const project = payload?.project || {};
  const projectUrl = project.web_url || '';
  const who = payload?.user_name
    || payload?.user?.username
    || payload?.user?.name;

  if (kind === 'push') {
    const ref = branchName(payload.ref);
    const commits = Array.isArray(payload.commits) ? payload.commits.length : 0;
    return {
      actionName: commits ? 'pushed_to' : 'pushed_new',
      targetType: 'branch',
      title: `${ref} (${commits} commit${commits === 1 ? '' : 's'})`,
      projectId: project.id ?? null,
      authorUsername: payload.user_username || who || null,
      authorName: payload.user_name ?? null,
      webUrl: projectUrl && ref ? `${projectUrl}/-/commits/${ref}` : null,
    };
  }

  if (kind === 'merge_request') {
    const attrs = payload.object_attributes || {};
    return {
      actionName: attrs.action === 'open' ? 'opened' : attrs.action === 'merge' ? 'merged' : attrs.action || 'updated',
      targetType: 'merge_request',
      targetIid: attrs.iid ?? null,
      title: attrs.title ?? null,
      projectId: project.id ?? null,
      authorUsername: payload.user?.username || who || null,
      authorName: payload.user?.name ?? null,
      webUrl: attrs.url ?? null,
    };
  }

  if (kind === 'issue') {
    const attrs = payload.object_attributes || {};
    return {
      actionName: attrs.action === 'open' ? 'opened' : attrs.action || 'updated',
      targetType: 'issue',
      targetIid: attrs.iid ?? null,
      title: attrs.title ?? null,
      projectId: project.id ?? null,
      authorUsername: payload.user?.username || who || null,
      authorName: payload.user?.name ?? null,
      webUrl: attrs.url ?? null,
    };
  }

  if (kind === 'note') {
    const attrs = payload.object_attributes || {};
    const target = payload.merge_request || payload.issue || payload.commit || {};
    return {
      actionName: 'commented',
      targetType: payload.merge_request ? 'merge_request' : payload.issue ? 'issue' : 'commit',
      targetIid: target.iid ?? null,
      title: target.title || target.message || '评论',
      noteBody: attrs.note ?? null,
      projectId: project.id ?? null,
      authorUsername: payload.user?.username || who || null,
      authorName: payload.user?.name ?? null,
      webUrl: attrs.url ?? null,
    };
  }

  if (kind === 'pipeline') {
    const attrs = payload.object_attributes || {};
    return {
      actionName: 'pipeline',
      targetType: 'pipeline',
      targetIid: attrs.id ?? null,
      title: `${attrs.status || 'pipeline'} @ ${attrs.ref || ''}`.trim(),
      projectId: project.id ?? null,
      authorUsername: payload.user?.username || who || null,
      authorName: payload.user?.name ?? null,
      webUrl: projectUrl && attrs.id ? `${projectUrl}/-/pipelines/${attrs.id}` : null,
    };
  }

  return {
    actionName: String(kind),
    targetType: payload?.object_kind ?? null,
    title: payload?.object_attributes?.title || payload?.event_name || String(kind),
    projectId: project.id ?? null,
    authorUsername: who || null,
    authorName: payload?.user?.name ?? null,
    webUrl: projectUrl || null,
  };
}
