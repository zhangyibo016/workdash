/**
 * lib/gitlab/sync.js — GitLab mirror worker.
 *
 * Pulls the signed-in user's merge requests, issues, todos, pipelines and
 * activity feed out of the GitLab REST API and upserts them into the
 * `gitlab_*` tables (migration 0008). Runs in-process — started from
 * instrumentation.js next to the CalDAV worker — because it is pure HTTP + pg
 * and does not need the shell-out plumbing the DingTalk/mail bridges have.
 *
 * Design notes:
 *  - One-way mirror. Nothing here writes to GitLab except the explicit
 *    pipeline actions, which are triggered by a user click in the panel.
 *  - Never throws into the caller's boot path: a failing GitLab sync logs and
 *    retries on the next tick; the dashboard keeps serving the last snapshot.
 *  - Relation flags (`is_author` / `is_assignee` / `is_reviewer`) are ORed on
 *    conflict because GitLab returns one list per relation and the same row can
 *    legitimately appear in more than one (e.g. review your own MR).
 */

import { gitlabConfig, gitlabConfigured } from './config.js';
import {
  GitlabError,
  redactGitlabError,
  getCurrentUser,
  listProjects,
  listMergeRequests,
  listIssues,
  listTodos,
  listPipelines,
  listEvents,
  runPipeline,
  retryPipeline,
  cancelPipeline,
} from './client.js';
import { query } from './db.js';
import { sendToAllSubscriptions } from '@/lib/push';

let running = false;
let intervalId = null;
let firstRunTimer = null;
let inFlightStartedAt = null;

/** In-memory mirror of the last run; the durable copy lives in gitlab_sync_state. */
let lastResult = null;

const STATE_LAST_SYNC = 'last_sync';
const STATE_EVENTS_SEEDED = 'events_seeded';

export function isGitlabSyncing() {
  return running;
}

export function getInMemoryStatus() {
  return { running, startedAt: inFlightStartedAt, lastResult };
}

function iso(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function readState(key) {
  const { rows } = await query(
    'SELECT value FROM gitlab_sync_state WHERE key = $1',
    [key],
  );
  return rows[0]?.value ?? null;
}

async function writeState(key, value) {
  await query(
    `INSERT INTO gitlab_sync_state (key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value == null ? null : String(value)],
  );
}

/**
 * Generic chunked upsert. Columns are written as-is (snake_case, matching the
 * mirror), `undefined` is normalized to NULL so absent API fields clear stale
 * values instead of silently keeping the old ones.
 */
async function upsertRows({ table, columns, rows, conflict, update, chunkSize = 100 }) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;

  const quotedColumns = columns.map((c) => `"${c}"`).join(', ');
  const conflictClause = conflict.map((c) => `"${c}"`).join(', ');
  const updateClause = update
    .map((c) => (c.includes('=') ? c : `"${c}" = EXCLUDED."${c}"`))
    .join(', ');
  let written = 0;

  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const values = [];
    const placeholders = chunk.map((row) => {
      const cells = columns.map((column) => {
        const raw = row[column];
        values.push(raw === undefined ? null : raw);
        return `$${values.length}`;
      });
      return `(${cells.join(', ')})`;
    });

    await query(
      `INSERT INTO "${table}" (${quotedColumns}) VALUES ${placeholders.join(', ')}
       ON CONFLICT (${conflictClause}) DO UPDATE SET ${updateClause}`,
      values,
    );
    written += chunk.length;
  }

  return written;
}

// ─── Row mappers: GitLab payload → mirror columns ────────────────────────────

function projectRow(p, syncedAt) {
  return {
    id: p.id,
    name: p.name ?? null,
    path_with_namespace: p.path_with_namespace ?? null,
    web_url: p.web_url ?? null,
    default_branch: p.default_branch ?? null,
    visibility: p.visibility ?? null,
    last_activity_at: iso(p.last_activity_at),
    open_issues_count: p.open_issues_count ?? null,
    star_count: p.star_count ?? null,
    synced_at: syncedAt,
  };
}

function mergeRequestRow(mr, relations, syncedAt) {
  return {
    id: mr.id,
    project_id: mr.project_id,
    iid: mr.iid,
    title: mr.title ?? null,
    state: mr.state ?? null,
    draft: Boolean(mr.draft),
    web_url: mr.web_url ?? null,
    source_branch: mr.source_branch ?? null,
    target_branch: mr.target_branch ?? null,
    author_username: mr.author?.username ?? null,
    author_name: mr.author?.name ?? null,
    author_avatar: mr.author?.avatar_url ?? null,
    labels_json: Array.isArray(mr.labels) ? mr.labels : [],
    user_notes_count: Number.isFinite(mr.user_notes_count) ? mr.user_notes_count : 0,
    has_conflicts: Boolean(mr.has_conflicts),
    is_author: Boolean(relations.author),
    is_assignee: Boolean(relations.assignee),
    is_reviewer: Boolean(relations.reviewer),
    created_at: iso(mr.created_at),
    updated_at: iso(mr.updated_at),
    merged_at: iso(mr.merged_at),
    closed_at: iso(mr.closed_at),
    synced_at: syncedAt,
  };
}

function issueRow(issue, relations, syncedAt) {
  return {
    id: issue.id,
    project_id: issue.project_id,
    iid: issue.iid,
    title: issue.title ?? null,
    state: issue.state ?? null,
    web_url: issue.web_url ?? null,
    author_username: issue.author?.username ?? null,
    author_name: issue.author?.name ?? null,
    labels_json: Array.isArray(issue.labels) ? issue.labels : [],
    milestone_title: issue.milestone?.title ?? null,
    due_date: issue.due_date ?? null,
    user_notes_count: Number.isFinite(issue.user_notes_count) ? issue.user_notes_count : 0,
    is_author: Boolean(relations.author),
    is_assignee: Boolean(relations.assignee),
    created_at: iso(issue.created_at),
    updated_at: iso(issue.updated_at),
    closed_at: iso(issue.closed_at),
    synced_at: syncedAt,
  };
}

function todoRow(todo, syncedAt) {
  return {
    id: todo.id,
    project_id: todo.project?.id ?? null,
    target_type: todo.target_type ?? null,
    target_iid: todo.target?.iid ?? null,
    target_url: todo.target_url ?? null,
    target_title: todo.target?.title ?? null,
    action_name: todo.action_name ?? null,
    state: todo.state ?? null,
    body: todo.body ?? null,
    author_username: todo.author?.username ?? null,
    author_name: todo.author?.name ?? null,
    created_at: iso(todo.created_at),
    updated_at: iso(todo.updated_at),
    done_at: iso(todo.done_at ?? (todo.state === 'done' ? todo.updated_at : null)),
    synced_at: syncedAt,
  };
}

function pipelineRow(pipeline, projectId, syncedAt) {
  return {
    id: pipeline.id,
    project_id: projectId,
    ref: pipeline.ref ?? null,
    status: pipeline.status ?? null,
    source: pipeline.source ?? null,
    sha: pipeline.sha ?? null,
    web_url: pipeline.web_url ?? null,
    user_username: pipeline.user?.username ?? null,
    duration: pipeline.duration ?? null,
    created_at: iso(pipeline.created_at),
    updated_at: iso(pipeline.updated_at),
    started_at: iso(pipeline.started_at),
    finished_at: iso(pipeline.finished_at),
    synced_at: syncedAt,
  };
}

function eventRow(event, syncedAt) {
  return {
    id: event.id,
    action_name: event.action_name ?? null,
    target_type: event.target_type ?? null,
    target_iid: event.target_iid ?? null,
    target_title: event.target_title ?? null,
    project_id: event.project_id ?? null,
    author_username: event.author_username ?? null,
    author_name: event.author?.name ?? null,
    author_avatar: event.author?.avatar_url ?? null,
    note_body: event.note?.body ?? null,
    push_data_json: event.push_data ?? {},
    web_url: event.target_url ?? null,
    created_at: iso(event.created_at),
    synced_at: syncedAt,
  };
}

/** Upsert a single pipeline object returned by an action (retry/run). */
export async function upsertPipelineObject(pipeline, projectId) {
  if (!pipeline?.id || !projectId) return false;
  await upsertRows({
    table: 'gitlab_pipelines',
    columns: Object.keys(pipelineRow(pipeline, projectId, new Date().toISOString())),
    rows: [pipelineRow(pipeline, projectId, new Date().toISOString())],
    conflict: ['id'],
    update: ['ref', 'status', 'source', 'web_url', 'duration', 'updated_at', 'started_at', 'finished_at', 'synced_at'],
  });
  return true;
}

// ─── Sync steps ──────────────────────────────────────────────────────────────

async function syncProjects(syncedAt) {
  const projects = await listProjects();
  const written = await upsertRows({
    table: 'gitlab_projects',
    columns: ['id', 'name', 'path_with_namespace', 'web_url', 'default_branch', 'visibility', 'last_activity_at', 'open_issues_count', 'star_count', 'synced_at'],
    rows: projects.map((p) => projectRow(p, syncedAt)),
    conflict: ['id'],
    update: ['name', 'path_with_namespace', 'web_url', 'default_branch', 'visibility', 'last_activity_at', 'open_issues_count', 'star_count', 'synced_at'],
  });
  return { written, projects };
}

async function syncMergeRequests(meId, syncedAt, historyDays) {
  const since = new Date(Date.now() - historyDays * 86_400_000).toISOString();
  const calls = [
    { query: { state: 'opened', assignee_id: meId }, relations: { assignee: true } },
    { query: { state: 'opened', reviewer_id: meId }, relations: { reviewer: true } },
    { query: { state: 'opened', author_id: meId }, relations: { author: true } },
    { query: { state: 'merged', assignee_id: meId, updated_after: since }, relations: { assignee: true } },
    { query: { state: 'merged', author_id: meId, updated_after: since }, relations: { author: true } },
  ];

  const byId = new Map();
  for (const call of calls) {
    const rows = await listMergeRequests(call.query, { maxPages: 2 });
    for (const mr of rows) {
      const current = byId.get(mr.id) || { mr, relations: { author: false, assignee: false, reviewer: false } };
      Object.assign(current.relations, call.relations);
      byId.set(mr.id, current);
    }
  }

  const written = await upsertRows({
    table: 'gitlab_merge_requests',
    columns: ['id', 'project_id', 'iid', 'title', 'state', 'draft', 'web_url', 'source_branch', 'target_branch', 'author_username', 'author_name', 'author_avatar', 'labels_json', 'user_notes_count', 'has_conflicts', 'is_author', 'is_assignee', 'is_reviewer', 'created_at', 'updated_at', 'merged_at', 'closed_at', 'synced_at'],
    rows: [...byId.values()].map(({ mr, relations }) => mergeRequestRow(mr, relations, syncedAt)),
    conflict: ['id'],
    update: ['title', 'state', 'draft', 'web_url', 'source_branch', 'target_branch', 'author_username', 'author_name', 'author_avatar', 'labels_json', 'user_notes_count', 'has_conflicts',
      // OR the relation flags: a later list call must only ever *add* a role.
      '"is_author" = "gitlab_merge_requests"."is_author" OR EXCLUDED."is_author"',
      '"is_assignee" = "gitlab_merge_requests"."is_assignee" OR EXCLUDED."is_assignee"',
      '"is_reviewer" = "gitlab_merge_requests"."is_reviewer" OR EXCLUDED."is_reviewer"',
      'created_at', 'updated_at', 'merged_at', 'closed_at', 'synced_at'],
  });

  return written;
}

async function syncIssues(meId, syncedAt, historyDays) {
  const since = new Date(Date.now() - historyDays * 86_400_000).toISOString();
  const calls = [
    { query: { state: 'opened', assignee_id: meId }, relations: { assignee: true } },
    { query: { state: 'opened', author_id: meId }, relations: { author: true } },
    { query: { state: 'closed', assignee_id: meId, updated_after: since }, relations: { assignee: true } },
  ];

  const byId = new Map();
  for (const call of calls) {
    const rows = await listIssues(call.query, { maxPages: 2 });
    for (const issue of rows) {
      const current = byId.get(issue.id) || { issue, relations: { author: false, assignee: false } };
      Object.assign(current.relations, call.relations);
      byId.set(issue.id, current);
    }
  }

  const written = await upsertRows({
    table: 'gitlab_issues',
    columns: ['id', 'project_id', 'iid', 'title', 'state', 'web_url', 'author_username', 'author_name', 'labels_json', 'milestone_title', 'due_date', 'user_notes_count', 'is_author', 'is_assignee', 'created_at', 'updated_at', 'closed_at', 'synced_at'],
    rows: [...byId.values()].map(({ issue, relations }) => issueRow(issue, relations, syncedAt)),
    conflict: ['id'],
    update: ['title', 'state', 'web_url', 'author_username', 'author_name', 'labels_json', 'milestone_title', 'due_date', 'user_notes_count',
      '"is_author" = "gitlab_issues"."is_author" OR EXCLUDED."is_author"',
      '"is_assignee" = "gitlab_issues"."is_assignee" OR EXCLUDED."is_assignee"',
      'created_at', 'updated_at', 'closed_at', 'synced_at'],
  });

  return written;
}

async function syncTodos(syncedAt) {
  const [pending, done] = await Promise.all([
    listTodos({ state: 'pending', per_page: 100 }, { maxPages: 1 }),
    listTodos({ state: 'done', per_page: 50 }, { maxPages: 1 }),
  ]);

  return upsertRows({
    table: 'gitlab_todos',
    columns: ['id', 'project_id', 'target_type', 'target_iid', 'target_url', 'target_title', 'action_name', 'state', 'body', 'author_username', 'author_name', 'created_at', 'updated_at', 'done_at', 'synced_at'],
    rows: [...pending, ...done].map((todo) => todoRow(todo, syncedAt)),
    conflict: ['id'],
    update: ['project_id', 'target_type', 'target_iid', 'target_url', 'target_title', 'action_name', 'state', 'body', 'author_username', 'author_name', 'created_at', 'updated_at', 'done_at', 'synced_at'],
  });
}

async function syncPipelines(projects, syncedAt) {
  let written = 0;
  for (const project of projects) {
    try {
      const pipelines = await listPipelines(project.id);
      written += await upsertRows({
        table: 'gitlab_pipelines',
        columns: ['id', 'project_id', 'ref', 'status', 'source', 'sha', 'web_url', 'user_username', 'duration', 'created_at', 'updated_at', 'started_at', 'finished_at', 'synced_at'],
        rows: pipelines.map((p) => pipelineRow(p, project.id, syncedAt)),
        conflict: ['id'],
        update: ['ref', 'status', 'source', 'sha', 'web_url', 'user_username', 'duration', 'created_at', 'updated_at', 'started_at', 'finished_at', 'synced_at'],
      });
    } catch (error) {
      // A single project the token can no longer read must not abort the run.
      console.warn(`[gitlab] pipelines for project ${project.id} failed: ${redactGitlabError(error)}`);
    }
  }
  return written;
}

async function syncEvents(syncedAt) {
  const after = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  const events = await listEvents({ after, per_page: 100 }, { maxPages: 2 });

  const written = await upsertRows({
    table: 'gitlab_events',
    columns: ['id', 'action_name', 'target_type', 'target_iid', 'target_title', 'project_id', 'author_username', 'author_name', 'author_avatar', 'note_body', 'push_data_json', 'web_url', 'created_at', 'synced_at'],
    rows: events.map((event) => eventRow(event, syncedAt)),
    conflict: ['id'],
    update: ['action_name', 'target_type', 'target_iid', 'target_title', 'project_id', 'author_username', 'author_name', 'author_avatar', 'note_body', 'push_data_json', 'web_url', 'created_at', 'synced_at'],
  });

  const seeded = await readState(STATE_EVENTS_SEEDED);
  if (!seeded) {
    // First run: the 7-day backfill is history, not news. Mark it both read and
    // notified, otherwise the sidebar badge opens at 100+ on a fresh install.
    await query(`UPDATE gitlab_events
                 SET notified_at = now(), read_at = now()
                 WHERE notified_at IS NULL OR read_at IS NULL`);
    await writeState(STATE_EVENTS_SEEDED, new Date().toISOString());
  }

  return written;
}

// ─── Notifications ───────────────────────────────────────────────────────────

const ACTION_LABELS = {
  opened: '新建',
  closed: '关闭',
  merged: '合并',
  approved: '批准',
  commented: '评论',
  pushed: '推送',
  pushed_new: '新建分支',
  pushed_to: '推送到',
  joined: '加入',
  left: '离开',
  created: '创建',
  updated: '更新',
  destroyed: '删除',
  reopened: '重新打开',
};

function eventSummary(row) {
  const action = ACTION_LABELS[row.action_name] || row.action_name || '更新';
  const who = row.author_name || row.author_username;
  const what = row.target_title || row.target_type || '';
  return `${who ? `${who} ` : ''}${action}${what ? ` ${what}` : ''}`.trim();
}

/**
 * Best-effort Web Push for events/todos that have not been announced yet.
 * Always marks them notified, even when push is unconfigured, so the in-app
 * centre does not re-announce them every cycle.
 */
export async function dispatchPendingNotifications() {
  const cfg = gitlabConfig();
  if (!cfg.notify) return 0;

  const [events, todos] = await Promise.all([
    query(
      `SELECT id, action_name, target_title, target_type, web_url, author_name, author_username
         FROM gitlab_events WHERE notified_at IS NULL
        ORDER BY created_at DESC NULLS LAST LIMIT 20`,
    ),
    query(
      `SELECT id, action_name, target_title, target_url, author_name, author_username
         FROM gitlab_todos WHERE notified_at IS NULL AND state = 'pending'
        ORDER BY created_at DESC NULLS LAST LIMIT 20`,
    ),
  ]);

  const items = [
    ...events.rows.map((row) => ({ id: row.id, body: eventSummary(row), url: row.web_url })),
    ...todos.rows.map((row) => ({
      id: row.id,
      body: `${row.author_name || row.author_username || 'GitLab'} ${
        row.action_name === 'directly_addressed' ? '@了你' :
        row.action_name === 'assigned' ? '指派给你' :
        row.action_name === 'review_requested' ? '请求你评审' :
        row.action_name === 'mentioned' ? '提到了你' :
        row.action_name === 'approval_required' ? '等待你批准' : row.action_name || '待办'
      }${row.target_title ? `：${row.target_title}` : ''}`,
      url: row.target_url,
    })),
  ];

  if (items.length === 0) return 0;

  for (const item of items.slice(0, 10)) {
    await sendToAllSubscriptions({
      title: 'GitLab',
      body: item.body,
      url: item.url || undefined,
    });
  }

  const eventIds = events.rows.map((row) => row.id);
  const todoIds = todos.rows.map((row) => row.id);
  if (eventIds.length) {
    await query('UPDATE gitlab_events SET notified_at = now() WHERE id = ANY($1::bigint[])', [eventIds]);
  }
  if (todoIds.length) {
    await query('UPDATE gitlab_todos SET notified_at = now() WHERE id = ANY($1::bigint[])', [todoIds]);
  }

  return items.length;
}

/**
 * Record an inbound GitLab webhook as an event and let the normal notification
 * pass pick it up. Used by app/api/gitlab/webhook.
 */
export async function ingestWebhookEvent({ actionName, targetType, targetIid, title, noteBody, projectId, authorUsername, authorName, webUrl }) {
  const syncedAt = new Date().toISOString();
  const key = Number.parseInt(`9${Date.now()}`, 10);
  await upsertRows({
    table: 'gitlab_events',
    columns: ['id', 'action_name', 'target_type', 'target_iid', 'target_title', 'project_id', 'author_username', 'author_name', 'note_body', 'web_url', 'created_at', 'synced_at'],
    rows: [{
      id: key,
      action_name: actionName ?? 'webhook',
      target_type: targetType ?? null,
      target_iid: targetIid ?? null,
      target_title: title ?? null,
      project_id: projectId ?? null,
      author_username: authorUsername ?? null,
      author_name: authorName ?? null,
      note_body: noteBody ?? null,
      web_url: webUrl ?? null,
      created_at: syncedAt,
      synced_at: syncedAt,
    }],
    conflict: ['id'],
    update: ['action_name', 'target_title', 'note_body', 'web_url', 'synced_at'],
  });
  return key;
}

// ─── Public runner ───────────────────────────────────────────────────────────

/**
 * One full mirror cycle. Safe to call concurrently — extra calls are skipped.
 * @param {{ trigger?: string }} [options]
 */
export async function runGitlabSync(options = {}) {
  const cfg = gitlabConfig();
  const trigger = options.trigger || 'manual';

  if (!gitlabConfigured()) {
    return { ok: false, skipped: true, reason: 'GitLab is not configured (set GITLAB_URL + GITLAB_TOKEN)' };
  }
  if (running) {
    return { ok: false, skipped: true, reason: 'Sync already in progress' };
  }

  running = true;
  inFlightStartedAt = new Date().toISOString();
  const syncedAt = new Date().toISOString();
  const counts = {};
  const errors = [];
  let user = null;

  try {
    user = await getCurrentUser();
    await writeState('user', JSON.stringify({
      id: user.id,
      username: user.username,
      name: user.name,
      avatarUrl: user.avatar_url,
      webUrl: user.web_url,
    }));

    const step = async (name, fn) => {
      try {
        counts[name] = await fn();
      } catch (error) {
        errors.push({ step: name, message: redactGitlabError(error) });
        console.warn(`[gitlab] ${name} failed: ${redactGitlabError(error)}`);
      }
    };

    let projects = [];
    await step('projects', async () => {
      const result = await syncProjects(syncedAt);
      projects = result.projects;
      return result.written;
    });

    await step('mergeRequests', () => syncMergeRequests(user.id, syncedAt, options.historyDays || 30));
    await step('issues', () => syncIssues(user.id, syncedAt, options.historyDays || 30));
    await step('todos', () => syncTodos(syncedAt));
    if (projects.length) await step('pipelines', () => syncPipelines(projects, syncedAt));
    await step('events', () => syncEvents(syncedAt));

    let notified = 0;
    await step('notifications', async () => {
      notified = await dispatchPendingNotifications();
      return notified;
    });

    lastResult = {
      ok: errors.length === 0,
      trigger,
      startedAt: inFlightStartedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - new Date(inFlightStartedAt).getTime(),
      user: user ? { username: user.username, name: user.name } : null,
      counts,
      errors,
    };

    await writeState(STATE_LAST_SYNC, JSON.stringify(lastResult));
    return lastResult;
  } finally {
    running = false;
    inFlightStartedAt = null;
  }
}

/** Read the durable last-sync record (survives process restarts). */
export async function readLastSync() {
  const raw = await readState(STATE_LAST_SYNC);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function readStoredUser() {
  const raw = await readState('user');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Pipeline actions — the only writes this integration makes to GitLab. */
export async function performPipelineAction({ action, projectId, pipelineId, ref }) {
  if (action === 'retry') {
    const pipeline = await retryPipeline(projectId, pipelineId);
    await upsertPipelineObject(pipeline, projectId);
    return { action, pipeline };
  }
  if (action === 'cancel') {
    const pipeline = await cancelPipeline(projectId, pipelineId);
    await upsertPipelineObject(pipeline, projectId);
    return { action, pipeline };
  }
  if (action === 'run') {
    const pipeline = await runPipeline(projectId, ref);
    await upsertPipelineObject(pipeline, projectId);
    return { action, pipeline };
  }
  throw new GitlabError(`Unknown pipeline action: ${action}`);
}

// ─── Worker lifecycle ────────────────────────────────────────────────────────

export function startGitlabSyncWorker() {
  if (intervalId) return { started: false, reason: 'already running' };
  if (!gitlabConfigured()) {
    console.info('[gitlab] Worker not started (GITLAB_TOKEN is not set)');
    return { started: false, reason: 'not configured' };
  }

  const cfg = gitlabConfig();
  const run = () => {
    runGitlabSync({ trigger: 'interval' }).catch((error) => {
      console.error('[gitlab] Background sync error:', redactGitlabError(error));
    });
  };

  firstRunTimer = setTimeout(run, 20_000);
  intervalId = setInterval(run, cfg.pollIntervalMs);
  intervalId.unref?.();
  firstRunTimer.unref?.();

  console.info(`[gitlab] Worker started (interval ${cfg.pollIntervalMs}ms, ${cfg.url})`);
  return { started: true, intervalMs: cfg.pollIntervalMs };
}

export function stopGitlabSyncWorker() {
  if (firstRunTimer) {
    clearTimeout(firstRunTimer);
    firstRunTimer = null;
  }
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
}
