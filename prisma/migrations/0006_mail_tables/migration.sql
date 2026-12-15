-- Mail mirror tables (Yungu org mailbox, you@example.com via IMAP).
--
-- Written by services/mail-bridge/collector.js and read by lib/mail +
-- app/api/mail via raw SQL. Intentionally NOT in prisma/schema.prisma so
-- Prisma Migrate never regenerates them (same pattern as 0002_dingtalk_chat_tables).
--
-- The collector is a one-way mirror: it fetches new/changed UIDs over IMAP and
-- upserts them here. Writes that need to reach the mailbox (mark read/send)
-- go through the IMAP/SMTP connection directly and merely refresh the mirror
-- on success.

CREATE TABLE IF NOT EXISTS "mail_messages" (
    "id" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "mailbox" TEXT NOT NULL,
    "folder" TEXT NOT NULL DEFAULT 'INBOX',
    "uid" TEXT NOT NULL,
    "message_id" TEXT,
    "thread_key" TEXT,
    "in_reply_to" TEXT,
    "references_json" JSONB NOT NULL DEFAULT '[]',
    "from_email" TEXT,
    "from_name" TEXT,
    "to_json" JSONB NOT NULL DEFAULT '[]',
    "cc_json" JSONB NOT NULL DEFAULT '[]',
    "subject" TEXT,
    "snippet" TEXT,
    "date" TIMESTAMP(3),
    "size_bytes" INTEGER,
    "has_attachments" BOOLEAN NOT NULL DEFAULT false,
    "attachments_json" JSONB NOT NULL DEFAULT '[]',
    "body_text" TEXT,
    "body_html" TEXT,
    "unread" BOOLEAN NOT NULL DEFAULT true,
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mail_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "mail_messages_mailbox_folder_uid_key"
    ON "mail_messages"("mailbox", "folder", "uid");
CREATE INDEX IF NOT EXISTS "idx_mail_messages_mailbox_date"
    ON "mail_messages"("mailbox", "date" DESC);
CREATE INDEX IF NOT EXISTS "idx_mail_messages_thread"
    ON "mail_messages"("mailbox", "thread_key");
CREATE INDEX IF NOT EXISTS "idx_mail_messages_message_id"
    ON "mail_messages"("message_id");
CREATE INDEX IF NOT EXISTS "idx_mail_messages_unread"
    ON "mail_messages"("mailbox", "folder", "date" DESC) WHERE "unread";

-- Per-folder IMAP sync cursor. uid_validity guards against the server recycling
-- UIDs after a mailbox rebuild: when it changes the collector resets last_uid
-- and refetches (upserts deduplicate by (mailbox, folder, uid)).
CREATE TABLE IF NOT EXISTS "mail_sync_state" (
    "mailbox" TEXT NOT NULL,
    "folder" TEXT NOT NULL,
    "uid_validity" BIGINT NOT NULL DEFAULT 0,
    "last_uid" BIGINT NOT NULL DEFAULT 0,
    "initial_sync_done" BOOLEAN NOT NULL DEFAULT false,
    "last_sync_at" TIMESTAMP(3),
    "last_error" TEXT,

    CONSTRAINT "mail_sync_state_pkey" PRIMARY KEY ("mailbox", "folder")
);
