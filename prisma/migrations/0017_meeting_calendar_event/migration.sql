-- Meeting title can come from the matched calendar event (or a user-edited
-- hint) instead of an LLM guess. The event JSON keeps enough context for the
-- clean/summary prompts and for replaying a job without re-reading the calendar.
ALTER TABLE "meeting_jobs"
  ADD COLUMN "topic_hint" TEXT,
  ADD COLUMN "calendar_event_id" TEXT,
  ADD COLUMN "calendar_event_json" JSONB;
