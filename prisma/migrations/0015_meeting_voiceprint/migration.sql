-- Diarization + people-linked voiceprint extraction result. Contains only
-- cluster metadata and confidence scores, never raw biometric vectors.
ALTER TABLE "meeting_jobs"
  ADD COLUMN "voiceprint_json" TEXT;
