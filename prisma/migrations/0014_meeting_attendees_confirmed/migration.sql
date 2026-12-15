-- Persist the pre-transcription attendee lock on the indexed meeting row.
ALTER TABLE "meetings"
  ADD COLUMN "attendees_confirmed" BOOLEAN NOT NULL DEFAULT false;
