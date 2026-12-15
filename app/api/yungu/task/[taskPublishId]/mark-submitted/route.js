import { NextResponse } from 'next/server';
import { readSnapshot, findTask } from '@/lib/yungu/snapshots';
import { markTaskSubmitted, YunguError } from '@/lib/yungu/client';
import { triggerCollectorRun } from '@/lib/yungu/runCollector';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

function fail(message, status = 400, extra = {}) {
  return NextResponse.json(
    { ok: false, error: message, ...extra },
    { status, headers: NO_STORE },
  );
}

/**
 * `POST /api/yungu/task/<taskPublishId>/mark-submitted`
 *
 * Marks a task that requires no attachment as submitted on Yungu, without
 * uploading anything. The platform only offers this "标记为已交" action for a
 * narrow slice of tasks (teacher's 上传附件 switch off → `needEnclosure` false,
 * still 未交, not expired), so the same guards are re-checked here rather than
 * trusting the button's visibility.
 */
export async function POST(_request, { params }) {
  const { taskPublishId } = await params;
  const task = findTask(readSnapshot('tasks.json'), taskPublishId);

  if (!task) return fail('本地快照里没有这条作业，请先刷新', 404);
  if (task.needEnclosure !== false) {
    return fail('这条作业需要提交附件，不能直接标记为已提交', 409);
  }
  if (task.doTaskStatus !== '未交') {
    return fail(`当前状态是「${task.doTaskStatus || '未知'}」，无需标记`, 409);
  }
  if (task.over === true) {
    return fail('作业已过期，不能标记为已提交', 409);
  }
  if (task.taskId == null || task.taskId === '') {
    return fail('这条作业缺少内部 taskId，无法标记', 422);
  }

  try {
    await markTaskSubmitted({
      taskId: task.taskId,
      distributionType: task.distributionType,
      teamId: task.teamId,
      // 个人分发任务的 stuId 就是收到任务的本人在平台上的 userId；用它兜底
      // session.json 缺 userId 的情况（缺失曾让平台回「当前学生没有收到这个
      // 任务」，见 client.js markTaskSubmitted 注释）。
      userId: task.stuId,
    });
    // 标记成功同样让快照刷新到「已交」，与提交作业保持一致。
    triggerCollectorRun('标记已提交');
    return NextResponse.json(
      {
        ok: true,
        marked: true,
        taskPublishId: String(taskPublishId),
        message: '已标记为已提交',
      },
      { status: 200, headers: NO_STORE },
    );
  } catch (error) {
    const expired =
      error instanceof YunguError && error.reason === 'session_expired';
    return fail(error.message || '标记失败', expired ? 401 : 502, {
      reason: error?.reason || 'unknown',
      code: error?.code ?? null,
    });
  }
}
