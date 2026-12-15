-- 承诺追踪器（promise-keeper）台账表。
-- 从钉钉聊天与 AI 听记里抽取的软承诺（“我回头发你”“下周给你”），
-- 本人承诺联动看板任务，AI 承诺到期由承诺 worker 自动兑现。

CREATE TABLE "promise_entries" (
    "id" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'chat',
    "maker" TEXT NOT NULL DEFAULT 'self',
    "makerName" TEXT,
    "counterparty" TEXT NOT NULL DEFAULT '',
    "quote" TEXT NOT NULL DEFAULT '',
    "task" TEXT NOT NULL DEFAULT '',
    "dueAt" TIMESTAMP(3),
    "dueKnown" BOOLEAN NOT NULL DEFAULT false,
    "conversationId" TEXT,
    "conversationTitle" TEXT,
    "sourceRef" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "task_note_path" TEXT,
    "fulfilled_at" TIMESTAMP(3),
    "reminded_at" TIMESTAMP(3),
    "gbrain_synced_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "promise_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "promise_entries_fingerprint_key" ON "promise_entries"("fingerprint");
CREATE INDEX "promise_entries_status_status_dueAt_idx" ON "promise_entries"("status", "due_at");
CREATE INDEX "promise_entries_maker_status_idx" ON "promise_entries"("maker", "status");
CREATE INDEX "promise_entries_sourceRef_idx" ON "promise_entries"("source_ref");
