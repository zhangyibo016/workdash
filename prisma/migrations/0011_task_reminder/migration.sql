-- 任务到期提醒的去重标记。
-- reminded_for = 触发提醒时的 when_date：同一个到期时间只提醒一次；
-- 用户改了任务时间后 when_date 变化，会重新进入待提醒状态。
--
-- 注意：这一列由 lib/taskReminder.js 用原生 SQL 更新，不走 Prisma 的
-- update()，否则 @updatedAt 会把 updated_at 顶到现在，autoArchiver 的
-- 「30 天未更新」判断就永远不会命中。

ALTER TABLE "tasks" ADD COLUMN "reminded_for" TIMESTAMP(3);