/**
 * lib/gitlab/config.js — environment-driven settings for the GitLab mirror.
 *
 * Same convention as lib/mail/config.js and lib/dingtalk/config.js: raw values
 * come from .env (loaded by compose for the app container). Read directly from
 * process.env rather than lib/config so this module stays importable from
 * plain Node (tests, scripts) without tripping the required-env validation.
 *
 * Everything is optional: with GITLAB_TOKEN unset the integration is disabled
 * and the worker never starts, so the dashboard boots exactly as before.
 */

function trim(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function intEnv(name, fallback) {
  const raw = trim(process.env[name]);
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function gitlabConfig() {
  return {
    url: (trim(process.env.GITLAB_URL) || 'https://gitlab.example.com').replace(/\/+$/, ''),
    token: trim(process.env.GITLAB_TOKEN),
    /** Poll cadence for the background worker; 5 minutes is plenty for a mirror. */
    pollIntervalMs: intEnv('GITLAB_POLL_INTERVAL_MS', 300_000),
    /** How many membership projects to walk for pipelines, newest activity first. */
    maxProjects: intEnv('GITLAB_MAX_PROJECTS', 25),
    /** Pipelines mirrored per project. */
    pipelinesPerProject: intEnv('GITLAB_PIPELINES_PER_PROJECT', 10),
    /** Per-request timeout for the GitLab REST API. */
    fetchTimeoutMs: intEnv('GITLAB_FETCH_TIMEOUT_MS', 30_000),
    /** In-app notification centre + Web Push on new events/todos. */
    notify: trim(process.env.GITLAB_NOTIFY) !== 'false',
    /** Shared secret for the /api/gitlab/webhook receiver; empty disables it. */
    webhookSecret: trim(process.env.GITLAB_WEBHOOK_SECRET),
    /** Allow pipeline retry/cancel/run from the UI. Read-only when false. */
    allowActions: trim(process.env.GITLAB_ALLOW_ACTIONS) === 'true',
  };
}

/** True when a token is present, i.e. the mirror and the panel have data. */
export function gitlabConfigured() {
  const cfg = gitlabConfig();
  return Boolean(cfg.token && cfg.url);
}

/** True when the UI may mutate remote state (pipeline retry/cancel/run). */
export function gitlabActionsAllowed() {
  const cfg = gitlabConfig();
  return Boolean(cfg.token && cfg.url && cfg.allowActions);
}
