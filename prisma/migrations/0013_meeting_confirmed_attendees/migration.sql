-- User-confirmed attendees from the meeting prefill card.
ALTER TABLE "meeting_jobs"
  ADD COLUMN "attendees_confirmed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "confirmed_attendees" JSONB;