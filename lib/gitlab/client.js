/**
 * lib/gitlab/client.js — thin REST client for the GitLab API (v4).
 *
 * Only the endpoints the mirror and the panel need. Everything is authenticated
 * with a personal access token (`PRIVATE-TOKEN`) that stays server-side: the
 * browser never sees it, and every route that reaches GitLab does so through
 * this module.
 *
 * List endpoints are paginated with GitLab's `x-next-page` header and capped by
 * `maxPages` so a pathological result set can never balloon a sync run.
 */

import { gitlabConfig } from './config.js';

export class GitlabError extends Error {
  constructor(message, { status = 0, body = '' } = {}) {
    super(message);
    this.name = 'GitlabError';
    this.status = status;
    this.body = body;
  }
}

/** Strip credentials and long query strings out of anything we log. */
export function redactGitlabError(error) {
  const status = error?.status ? `HTTP ${error.status}` : '';
  const message = String(error?.message || error);
  return [status, message].filter(Boolean).join(' ');
}

function buildUrl(cfg, apiPath, searchParams) {
  const base = `${cfg.url}/api/v4`;
  const path = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const url = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(searchParams || {})) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

/**
 * One GitLab API call.
 *
 * @param {string} apiPath e.g. '/merge_requests'
 * @param {{
 *   method?: string,
 *   query?: Record<string, unknown>,
 *   body?: unknown,
 *   token?: string,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<{ data: any, headers: Headers }>}
 */
export async function gitlabRequest(apiPath, options = {}) {
  const cfg = gitlabConfig();
  const token = options.token || cfg.token;
  if (!cfg.url) throw new GitlabError('GitLab URL is not configured');
  if (!token) throw new GitlabError('GitLab token is not configured');

  const url = buildUrl(cfg, apiPath, options.query);
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs || cfg.fetchTimeoutMs,
  );

  try {
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers: {
        'PRIVATE-TOKEN': token,
        Accept: 'application/json',
        ...(options.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
      cache: 'no-store',
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new GitlabError(
        `GitLab ${response.status} ${response.statusText} for ${url.pathname}`,
        { status: response.status, body: body.slice(0, 500) },
      );
    }

    const text = await response.text();
    return {
      data: text ? JSON.parse(text) : null,
      headers: response.headers,
    };
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new GitlabError(`GitLab request timed out for ${url.pathname}`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Page through a list endpoint until GitLab stops handing out pages.
 *
 * @param {string} apiPath
 * @param {Record<string, unknown>} query
 * @param {{ token?: string, maxPages?: number, perPage?: number, timeoutMs?: number }} [options]
 * @returns {Promise<any[]>}
 */
export async function gitlabList(apiPath, query = {}, options = {}) {
  const perPage = options.perPage || 100;
  const maxPages = options.maxPages || 10;
  const rows = [];
  let page = 1;

  while (page <= maxPages) {
    const { data, headers } = await gitlabRequest(apiPath, {
      query: { ...query, per_page: perPage, page },
      token: options.token,
      timeoutMs: options.timeoutMs,
    });
    if (!Array.isArray(data)) break;
    rows.push(...data);
    const next = Number.parseInt(headers.get('x-next-page') || '', 10);
    if (!Number.isFinite(next) || next <= page) break;
    page = next;
  }

  return rows;
}

/** The authenticated user — used for "me" ids and the status panel. */
export async function getCurrentUser(options = {}) {
  const { data } = await gitlabRequest('/user', { token: options.token });
  return data;
}

/** Membership projects ordered by latest activity. */
export async function listProjects(options = {}) {
  const cfg = gitlabConfig();
  return gitlabList(
    '/projects',
    {
      membership: true,
      simple: true,
      order_by: 'last_activity_at',
      archived: false,
    },
    { token: options.token, maxPages: options.maxPages || 3 },
  ).then((rows) => rows.slice(0, cfg.maxProjects));
}

/**
 * `scope=all` is required for `assignee_id` / `reviewer_id` / `author_id` to
 * work: with the default `scope=created_by_me` GitLab ignores them.
 */
export async function listMergeRequests(query, options = {}) {
  return gitlabList('/merge_requests', { scope: 'all', ...query }, options);
}

export async function listIssues(query, options = {}) {
  return gitlabList('/issues', { scope: 'all', ...query }, options);
}

export async function listTodos(query = {}, options = {}) {
  return gitlabList('/todos', query, options);
}

export async function listPipelines(projectId, options = {}) {
  const cfg = gitlabConfig();
  return gitlabList(
    `/projects/${projectId}/pipelines`,
    { order_by: 'updated_at', sort: 'desc' },
    { token: options.token, perPage: cfg.pipelinesPerProject, maxPages: 1 },
  );
}

export async function listPipelineJobs(projectId, pipelineId, options = {}) {
  return gitlabList(`/projects/${projectId}/pipelines/${pipelineId}/jobs`, {}, {
    token: options.token,
    perPage: 100,
    maxPages: 1,
  });
}

/** Current user's activity feed. `after` is an ISO date (YYYY-MM-DD). */
export async function listEvents(query, options = {}) {
  return gitlabList('/events', query, options);
}

export async function runPipeline(projectId, ref, options = {}) {
  const { data } = await gitlabRequest(`/projects/${projectId}/pipeline`, {
    method: 'POST',
    body: { ref },
    token: options.token,
  });
  return data;
}

export async function retryPipeline(projectId, pipelineId, options = {}) {
  const { data } = await gitlabRequest(
    `/projects/${projectId}/pipelines/${pipelineId}/retry`,
    { method: 'POST', body: {}, token: options.token },
  );
  return data;
}

export async function cancelPipeline(projectId, pipelineId, options = {}) {
  const { data } = await gitlabRequest(
    `/projects/${projectId}/pipelines/${pipelineId}/cancel`,
    { method: 'POST', body: {}, token: options.token },
  );
  return data;
}
