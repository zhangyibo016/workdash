/**
 * lib/gitlab/store.js — read queries over the GitLab mirror.
 *
 * Every list query joins `gitlab_projects` so the UI always gets the project
 * name/path/url alongside the row without a second round-trip. Filters are
 * bound parameters; only the whitelisted sort/limit shapes are interpolated.
 */

import { query } from './db.js';
import {
  serializeProject,
  serializeMergeRequest,
  serializeIssue,
  serializeTodo,
  serializePipeline,
  serializeEvent,
} from './serialize.js';

const PROJECT_JOIN = `
  LEFT JOIN gitlab_projects p ON p.id = t.project_id
`;
const PROJECT_COLUMNS = `
  p.name AS project_name,
  p.path_with_namespace AS project_path,
  p.web_url AS project_web_url
`;

function clampLimit(raw, fallback = 50, max = 200) {
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(value, max);
}

/** `q` matches title / project path / author, case-insensitively. */
function textFilter(params, q) {
  if (!q) return '';
  params.push(`%${q}%`);
  const p = params.length;
  return ` AND (t.title ILIKE $${p} OR p.path_with_namespace ILIKE $${p} OR t.author_name ILIKE $${p} OR t.author_username ILIKE $${p})`;
}

export async function listMergeRequests({ state = '', role = '', q = '', limit } = {}) {
  const params = [];
  let where = 'WHERE 1 = 1';
  if (state) {
    params.push(state);
    where += ` AND t.state = $${params.length}`;
  }
  if (role === 'author') where += ' AND t.is_author';
  else if (role === 'assignee') where += ' AND t.is_assignee';
  else if (role === 'reviewer') where += ' AND t.is_reviewer';
  where += textFilter(params, q);

  const { rows } = await query(
    `SELECT t.*, ${PROJECT_COLUMNS} FROM gitlab_merge_requests t ${PROJECT_JOIN}
     ${where}
     ORDER BY t.updated_at DESC NULLS LAST
     LIMIT $${params.length + 1}`,
    [...params, clampLimit(limit)],
  );
  return rows.map(serializeMergeRequest);
}

export async function listIssues({ state = '', role = '', q = '', limit } = {}) {
  const params = [];
  let where = 'WHERE 1 = 1';
  if (state) {
    params.push(state);
    where += ` AND t.state = $${params.length}`;
  }
  if (role === 'author') where += ' AND t.is_author';
  else if (role === 'assignee') where += ' AND t.is_assignee';
  where += textFilter(params, q);

  const { rows } = await query(
    `SELECT t.*, ${PROJECT_COLUMNS} FROM gitlab_issues t ${PROJECT_JOIN}
     ${where}
     ORDER BY t.updated_at DESC NULLS LAST
     LIMIT $${params.length + 1}`,
    [...params, clampLimit(limit)],
  );
  return rows.map(serializeIssue);
}

export async function listTodos({ state = 'pending', q = '', limit } = {}) {
  const params = [];
  let where = 'WHERE 1 = 1';
  if (state) {
    params.push(state);
    where += ` AND t.state = $${params.length}`;
  }
  where += textFilter(params, q);

  const { rows } = await query(
    `SELECT t.*, ${PROJECT_COLUMNS} FROM gitlab_todos t ${PROJECT_JOIN}
     ${where}
     ORDER BY t.created_at DESC NULLS LAST
     LIMIT $${params.length + 1}`,
    [...params, clampLimit(limit)],
  );
  return rows.map(serializeTodo);
}

export async function listPipelines({ projectId = '', status = '', limit } = {}) {
  const params = [];
  let where = 'WHERE 1 = 1';
  if (projectId) {
    params.push(Number.parseInt(projectId, 10));
    where += ` AND t.project_id = $${params.length}`;
  }
  if (status) {
    params.push(status);
    where += ` AND t.status = $${params.length}`;
  }

  const { rows } = await query(
    `SELECT t.*, ${PROJECT_COLUMNS} FROM gitlab_pipelines t ${PROJECT_JOIN}
     ${where}
     ORDER BY t.created_at DESC NULLS LAST
     LIMIT $${params.length + 1}`,
    [...params, clampLimit(limit, 50)],
  );
  return rows.map(serializePipeline);
}

export async function listProjects({ q = '', limit } = {}) {
  const params = [];
  let where = 'WHERE 1 = 1';
  if (q) {
    params.push(`%${q}%`);
    where += ` AND (t.name ILIKE $${params.length} OR t.path_with_namespace ILIKE $${params.length})`;
  }

  const { rows } = await query(
    `SELECT t.* FROM gitlab_projects t
     ${where}
     ORDER BY t.last_activity_at DESC NULLS LAST
     LIMIT $${params.length + 1}`,
    [...params, clampLimit(limit, 100)],
  );
  return rows.map(serializeProject);
}

/** Latest pipeline per project — the "repo health" column of the panel. */
export async function listProjectPipelineSummary() {
  // DISTINCT ON keeps exactly one row per project even when two pipelines
  // share a created_at (two branches pushed in the same second); the id
  // tiebreak makes the winner stable across runs.
  const { rows } = await query(
    `SELECT * FROM (
       SELECT DISTINCT ON (t.project_id)
              t.project_id,
              t.status,
              t.ref,
              t.web_url,
              t.created_at,
              p.name AS project_name,
              p.path_with_namespace AS project_path,
              p.web_url AS project_web_url
         FROM gitlab_pipelines t
         JOIN gitlab_projects p ON p.id = t.project_id
        ORDER BY t.project_id, t.created_at DESC NULLS LAST, t.id DESC
     ) latest
     ORDER BY created_at DESC NULLS LAST`,
  );

  return rows.reduce((acc, row) => {
    acc.set(Number(row.project_id), {
      projectId: Number(row.project_id),
      projectName: row.project_name,
      projectPath: row.project_path,
      projectWebUrl: row.project_web_url,
      status: row.status,
      ref: row.ref,
      webUrl: row.web_url,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    });
    return acc;
  }, new Map());
}

export async function listEvents({ unreadOnly = false, limit } = {}) {
  const where = unreadOnly ? 'WHERE t.read_at IS NULL' : 'WHERE 1 = 1';
  const { rows } = await query(
    `SELECT t.*, ${PROJECT_COLUMNS} FROM gitlab_events t ${PROJECT_JOIN}
     ${where}
     ORDER BY t.created_at DESC NULLS LAST
     LIMIT $1`,
    [clampLimit(limit, 50)],
  );
  return rows.map(serializeEvent);
}

/** Counts the panel header and the sidebar badge are built from. */
export async function summaryCounts() {
  const [mrs, issues, todos, pipelines, events, projects, unread] = await Promise.all([
    query(`SELECT count(*)::int AS n FROM gitlab_merge_requests WHERE state = 'opened'`),
    query(`SELECT count(*)::int AS n FROM gitlab_issues WHERE state = 'opened'`),
    query(`SELECT count(*)::int AS n FROM gitlab_todos WHERE state = 'pending'`),
    query(`SELECT status, count(*)::int AS n FROM gitlab_pipelines GROUP BY status`),
    query(`SELECT count(*)::int AS n FROM gitlab_events WHERE created_at > now() - interval '30 days'`),
    query(`SELECT count(*)::int AS n FROM gitlab_projects`),
    query(`
      SELECT
        (SELECT count(*)::int FROM gitlab_events WHERE read_at IS NULL)
        + (SELECT count(*)::int FROM gitlab_todos WHERE read_at IS NULL AND state = 'pending') AS n
    `),
  ]);

  const pipelineStatus = {};
  for (const row of pipelines.rows) pipelineStatus[row.status] = row.n;

  return {
    mergeRequests: mrs.rows[0].n,
    issues: issues.rows[0].n,
    todos: todos.rows[0].n,
    pipelines: pipelineStatus,
    pipelineFailed: (pipelineStatus.failed || 0) + (pipelineStatus.canceled || 0),
    events30d: events.rows[0].n,
    projects: projects.rows[0].n,
    unread: unread.rows[0].n,
  };
}

/** Mark events read; `all: true` clears the whole feed. */
export async function markEventsRead({ ids = [], all = false } = {}) {
  if (all) {
    const { rowCount } = await query('UPDATE gitlab_events SET read_at = now() WHERE read_at IS NULL');
    return rowCount;
  }
  const list = ids.map((id) => Number.parseInt(id, 10)).filter(Number.isFinite);
  if (!list.length) return 0;
  const { rowCount } = await query(
    'UPDATE gitlab_events SET read_at = now() WHERE read_at IS NULL AND id = ANY($1::bigint[])',
    [list],
  );
  return rowCount;
}

export async function markTodosRead({ ids = [], all = false } = {}) {
  if (all) {
    const { rowCount } = await query('UPDATE gitlab_todos SET read_at = now() WHERE read_at IS NULL');
    return rowCount;
  }
  const list = ids.map((id) => Number.parseInt(id, 10)).filter(Number.isFinite);
  if (!list.length) return 0;
  const { rowCount } = await query(
    'UPDATE gitlab_todos SET read_at = now() WHERE read_at IS NULL AND id = ANY($1::bigint[])',
    [list],
  );
  return rowCount;
}
