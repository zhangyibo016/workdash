-- Meeting notes: subject folder + recording start time.
ALTER TABLE "meeting_jobs" ADD COLUMN "subject" TEXT;
ALTER TABLE "meeting_jobs" ADD COLUMN "recorded_at" TIMESTAMP(3);
