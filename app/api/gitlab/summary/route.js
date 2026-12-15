import { gitlabConfigured, gitlabActionsAllowed, gitlabConfig } from '@/lib/gitlab/config';
import { summaryCounts, listProjectPipelineSummary, listProjects } from '@/lib/gitlab/store';
import { readLastSync, readStoredUser, getInMemoryStatus } from '@/lib/gitlab/sync';
import { jsonOk, handle } from '@/lib/gitlab/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/gitlab/summary — everything the panel header + sidebar badge need.
 *
 * Returns `configured: false` (with empty counters) when GITLAB_TOKEN is unset,
 * so the UI can show setup instructions instead of a broken empty board.
 */
export const GET = handle(async () => {
  const configured = gitlabConfigured();
  const cfg = gitlabConfig();
  if (!configured) {
    return jsonOk({
      configured: false,
      actionsAllowed: false,
      url: cfg.url,
      user: null,
      lastSync: null,
      counts: {
        mergeRequests: 0, issues: 0, todos: 0, pipelines: {}, pipelineFailed: 0,
        events30d: 0, projects: 0, unread: 0,
      },
      projectPipelines: [],
    });
  }

  const [counts, pipelineMap, projects, lastSync, user] = await Promise.all([
    summaryCounts(),
    listProjectPipelineSummary(),
    listProjects({ limit: 100 }),
    readLastSync(),
    readStoredUser(),
  ]);

  // Surface the live failure reason on first-ever sync (nothing mirrored yet).
  const pipelineByProject = {};
  for (const entry of pipelineMap.values()) pipelineByProject[entry.projectId] = entry;

  return jsonOk({
    configured: true,
    actionsAllowed: gitlabActionsAllowed(),
    url: cfg.url,
    pollIntervalMs: cfg.pollIntervalMs,
    notify: cfg.notify,
    user,
    lastSync,
    live: getInMemoryStatus(),
    counts,
    projectPipelines: projects.map((project) => ({
      ...project,
      pipeline: pipelineByProject[project.id] || null,
    })),
  });
});
