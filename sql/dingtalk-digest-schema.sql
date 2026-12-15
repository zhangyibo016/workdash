-- dingtalk digest pipeline schema — applied by hand via psql (the dingtalk
-- tables are managed by services/dingtalk-bridge via raw SQL, not prisma).
--
-- ingested_at: wall-clock time the row first landed in the mirror. The digest
-- pipeline uses it (never created_at) to find windows with new/changed data,
-- so messages that backfill adds months later are not silently skipped by a
-- created_at watermark. Existing rows get ALTER-time now() — correct: they
-- were "already ingested" at migration time, and the retroactive replay
-- processes by explicit date range instead.
--
-- dingtalk_digest_windows: one row per (conversation, day) compilation, so
-- state is per-window (a partial window retries alone) rather than per-run.

ALTER TABLE dingtalk_messages
  ADD COLUMN IF NOT EXISTS ingested_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_dingtalk_messages_ingested_at
  ON dingtalk_messages (ingested_at);

CREATE TABLE IF NOT EXISTS dingtalk_digest_windows (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  conversation_id text NOT NULL REFERENCES dingtalk_conversations(id) ON UPDATE CASCADE ON DELETE CASCADE,
  day date NOT NULL,
  status text NOT NULL DEFAULT 'pending',        -- pending | ok | empty | partial
  digest_page text,                              -- vault-relative path of the day digest
  message_count integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  compiled_at timestamp(3),
  UNIQUE (conversation_id, day)
);

CREATE INDEX IF NOT EXISTS idx_dingtalk_digest_windows_status
  ON dingtalk_digest_windows (status);
