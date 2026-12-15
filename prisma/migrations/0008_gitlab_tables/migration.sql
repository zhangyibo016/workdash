-- GitLab mirror tables (gitlab.example.com).
--
-- Written by lib/gitlab/sync.js (in-process worker, started from
-- instrumentation.js) and read by lib/gitlab + app/api/gitlab via raw SQL.
-- Intentionally NOT in prisma/schema.prisma so Prisma Migrate never
-- regenerates them (same pattern as 0002_dingtalk_chat_tables / 0006_mail_tables).
--
-- The mirror is one-way: the worker pulls the signed-in user's merge requests,
-- issues, todos, pipelines and activity feed and upserts them here. Pipeline
-- actions (retry/cancel/run) go straight to the GitLab API and only refresh
-- the mirror on success.
--
-- `is_author` / `is_assignee` / `is_reviewer` are the *relation* of the token
-- owner to the row. GitLab's list endpoints return one merged list per
-- relation, so the worker unions them and ORs the booleans on conflict instead
-- of dropping the row when a second relation shows up.
--
-- `read_at` / `notified_at` on gitlab_events are WorkDash-local bookkeeping
-- (in-app notification centre + optional Web Push); they never sync back.

CREATE TABLE IF NOT EXISTS "gitlab_projects" (
    "id" BIGINT NOT NULL,
    "name" TEXT,
    "path_with_namespace" TEXT,
    "web_url" TEXT,
    "default_branch" TEXT,
    "visibility" TEXT,
    "last_activity_at" TIMESTAMPTZ,
    "open_issues_count" INTEGER,
    "star_count" INTEGER,
    "synced_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "gitlab_projects_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "idx_gitlab_projects_activity"
    ON "gitlab_projects"("last_activity_at" DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS "gitlab_merge_requests" (
    "id" BIGINT NOT NULL,
    "project_id" BIGINT NOT NULL,
    "iid" INTEGER NOT NULL,
    "title" TEXT,
    "state" TEXT,
    "draft" BOOLEAN NOT NULL DEFAULT false,
    "web_url" TEXT,
    "source_branch" TEXT,
    "target_branch" TEXT,
    "author_username" TEXT,
    "author_name" TEXT,
    "author_avatar" TEXT,
    "labels_json" JSONB NOT NULL DEFAULT '[]',
    "user_notes_count" INTEGER NOT NULL DEFAULT 0,
    "has_conflicts" BOOLEAN NOT NULL DEFAULT false,
    "is_author" BOOLEAN NOT NULL DEFAULT false,
    "is_assignee" BOOLEAN NOT NULL DEFAULT false,
    "is_reviewer" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ,
    "updated_at" TIMESTAMPTZ,
    "merged_at" TIMESTAMPTZ,
    "closed_at" TIMESTAMPTZ,
    "synced_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "gitlab_merge_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "idx_gitlab_mrs_project_state"
    ON "gitlab_merge_requests"("project_id", "state");
CREATE INDEX IF NOT EXISTS "idx_gitlab_mrs_updated"
    ON "gitlab_merge_requests"("updated_at" DESC NULLS LAST);
-- The panel's default view is "open MRs where I'm involved"; the partial index
-- keeps that scan tiny even when the mirror has years of merged MRs.
CREATE INDEX IF NOT EXISTS "idx_gitlab_mrs_mine_open"
    ON "gitlab_merge_requests"("updated_at" DESC NULLS LAST)
    WHERE "state" = 'opened' AND ("is_author" OR "is_assignee" OR "is_reviewer");

CREATE TABLE IF NOT EXISTS "gitlab_issues" (
    "id" BIGINT NOT NULL,
    "project_id" BIGINT NOT NULL,
    "iid" INTEGER NOT NULL,
    "title" TEXT,
    "state" TEXT,
    "web_url" TEXT,
    "author_username" TEXT,
    "author_name" TEXT,
    "labels_json" JSONB NOT NULL DEFAULT '[]',
    "milestone_title" TEXT,
    "due_date" DATE,
    "user_notes_count" INTEGER NOT NULL DEFAULT 0,
    "is_author" BOOLEAN NOT NULL DEFAULT false,
    "is_assignee" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ,
    "updated_at" TIMESTAMPTZ,
    "closed_at" TIMESTAMPTZ,
    "synced_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "gitlab_issues_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "idx_gitlab_issues_project_state"
    ON "gitlab_issues"("project_id", "state");
CREATE INDEX IF NOT EXISTS "idx_gitlab_issues_updated"
    ON "gitlab_issues"("updated_at" DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS "idx_gitlab_issues_mine_open"
    ON "gitlab_issues"("updated_at" DESC NULLS LAST)
    WHERE "state" = 'opened' AND ("is_author" OR "is_assignee");

-- GitLab todos (the bell list). `state` is GitLab's pending/done; `read_at` is
-- WorkDash's own "I've seen it in the panel" marker.
CREATE TABLE IF NOT EXISTS "gitlab_todos" (
    "id" BIGINT NOT NULL,
    "project_id" BIGINT,
    "target_type" TEXT,
    "target_iid" INTEGER,
    "target_url" TEXT,
    "target_title" TEXT,
    "action_name" TEXT,
    "state" TEXT,
    "body" TEXT,
    "author_username" TEXT,
    "author_name" TEXT,
    "created_at" TIMESTAMPTZ,
    "updated_at" TIMESTAMPTZ,
    "done_at" TIMESTAMPTZ,
    "read_at" TIMESTAMPTZ,
    "notified_at" TIMESTAMPTZ,
    "synced_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "gitlab_todos_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "idx_gitlab_todos_state"
    ON "gitlab_todos"("state", "created_at" DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS "gitlab_pipelines" (
    "id" BIGINT NOT NULL,
    "project_id" BIGINT NOT NULL,
    "ref" TEXT,
    "status" TEXT,
    "source" TEXT,
    "sha" TEXT,
    "web_url" TEXT,
    "user_username" TEXT,
    "duration" INTEGER,
    "created_at" TIMESTAMPTZ,
    "updated_at" TIMESTAMPTZ,
    "started_at" TIMESTAMPTZ,
    "finished_at" TIMESTAMPTZ,
    "synced_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "gitlab_pipelines_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "idx_gitlab_pipelines_project_created"
    ON "gitlab_pipelines"("project_id", "created_at" DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS "gitlab_events" (
    "id" BIGINT NOT NULL,
    "action_name" TEXT,
    "target_type" TEXT,
    "target_iid" INTEGER,
    "target_title" TEXT,
    "project_id" BIGINT,
    "author_username" TEXT,
    "author_name" TEXT,
    "author_avatar" TEXT,
    "note_body" TEXT,
    "push_data_json" JSONB NOT NULL DEFAULT '{}',
    "web_url" TEXT,
    "created_at" TIMESTAMPTZ,
    "read_at" TIMESTAMPTZ,
    "notified_at" TIMESTAMPTZ,
    "synced_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "gitlab_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "idx_gitlab_events_created"
    ON "gitlab_events"("created_at" DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS "idx_gitlab_events_unread"
    ON "gitlab_events"("created_at" DESC NULLS LAST) WHERE "read_at" IS NULL;

-- Small key/value scratch for cursors and the last-sync stamp. `key` is the
-- primary key so `INSERT ... ON CONFLICT` is the only upsert shape needed.
CREATE TABLE IF NOT EXISTS "gitlab_sync_state" (
    "key" TEXT NOT NULL,
    "value" TEXT,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "gitlab_sync_state_pkey" PRIMARY KEY ("key")
);
