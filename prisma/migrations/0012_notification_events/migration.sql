-- 通知去重台账。
-- 每个可推送事件一个 dedupe_key：插入成功 = 第一次见到该事件，才真正推送；
-- 重复事件被 ON CONFLICT 挡掉，容器重启 / 采集器重复写都不会二次轰炸。
-- 投递失败（没有订阅、VAPID 未配置）时调用方会删掉这行，下一轮继续重试。

CREATE TABLE "notification_events" (
    "id" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'general',
    "title" TEXT NOT NULL DEFAULT '',
    "body" TEXT NOT NULL DEFAULT '',
    "url" TEXT NOT NULL DEFAULT '/',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "notification_events_dedupe_key_key" ON "notification_events"("dedupe_key");
CREATE INDEX "notification_events_created_at_idx" ON "notification_events"("created_at");