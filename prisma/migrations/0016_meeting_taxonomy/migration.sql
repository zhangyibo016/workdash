-- The meeting clean pass writes `category` and `meeting_kind` into the note
-- frontmatter. Without these columns the indexer's meeting upsert fails, so
-- the note exists in the vault but never becomes a Meeting row.
ALTER TABLE "meetings"
  ADD COLUMN "meeting_kind" TEXT,
  ADD COLUMN "category" TEXT;
