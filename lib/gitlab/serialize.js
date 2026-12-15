/**
 * lib/gitlab/serialize.js — DB row → API payload mapping for the GitLab mirror.
 *
 * The mirror stores GitLab's snake_case verbatim; the API hands the UI a
 * camelCase shape with the timestamps already ISO-normalized so the client
 * never has to guess whether it got a Date, a string or null.
 */

function iso(value) {
  return value ? new Date(value).toISOString() : null;
}

function labels(value) {
  return Array.isArray(value) ? value : [];
}

function projectRef(row) {
  return {
    id: row.project_id != null ? Number(row.project_id) : null,
    name: row.project_name || null,
    path: row.project_path || null,
    webUrl: row.project_web_url || null,
  };
}

export function serializeProject(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: row.name,
    path: row.path_with_namespace,
    webUrl: row.web_url,
    defaultBranch: row.default_branch,
    visibility: row.visibility,
    lastActivityAt: iso(row.last_activity_at),
    openIssuesCount: row.open_issues_count ?? null,
    starCount: row.star_count ?? null,
    syncedAt: iso(row.synced_at),
  };
}

export function serializeMergeRequest(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    iid: row.iid,
    title: row.title,
    state: row.state,
    draft: row.draft,
    webUrl: row.web_url,
    sourceBranch: row.source_branch,
    targetBranch: row.target_branch,
    author: {
      username: row.author_username,
      name: row.author_name,
      avatar: row.author_avatar,
    },
    labels: labels(row.labels_json),
    notesCount: row.user_notes_count ?? 0,
    hasConflicts: row.has_conflicts,
    roles: {
      author: row.is_author,
      assignee: row.is_assignee,
      reviewer: row.is_reviewer,
    },
    project: projectRef(row),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    mergedAt: iso(row.merged_at),
    closedAt: iso(row.closed_at),
  };
}

export function serializeIssue(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    iid: row.iid,
    title: row.title,
    state: row.state,
    webUrl: row.web_url,
    author: { username: row.author_username, name: row.author_name },
    labels: labels(row.labels_json),
    milestone: row.milestone_title || null,
    dueDate: row.due_date ? new Date(row.due_date).toISOString().slice(0, 10) : null,
    notesCount: row.user_notes_count ?? 0,
    roles: { author: row.is_author, assignee: row.is_assignee },
    project: projectRef(row),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    closedAt: iso(row.closed_at),
  };
}

export function serializeTodo(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    targetType: row.target_type,
    targetIid: row.target_iid,
    targetUrl: row.target_url,
    title: row.target_title,
    actionName: row.action_name,
    state: row.state,
    body: row.body,
    author: { username: row.author_username, name: row.author_name },
    project: projectRef(row),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    doneAt: iso(row.done_at),
    readAt: iso(row.read_at),
  };
}

export function serializePipeline(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    ref: row.ref,
    status: row.status,
    source: row.source,
    sha: row.sha ? String(row.sha).slice(0, 8) : null,
    webUrl: row.web_url,
    user: row.user_username,
    duration: row.duration ?? null,
    project: projectRef(row),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
  };
}

export function serializeEvent(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    actionName: row.action_name,
    targetType: row.target_type,
    targetIid: row.target_iid,
    title: row.target_title,
    noteBody: row.note_body,
    pushData: row.push_data_json && typeof row.push_data_json === 'object' ? row.push_data_json : {},
    webUrl: row.web_url,
    author: {
      username: row.author_username,
      name: row.author_name,
      avatar: row.author_avatar,
    },
    project: projectRef(row),
    createdAt: iso(row.created_at),
    readAt: iso(row.read_at),
  };
}
