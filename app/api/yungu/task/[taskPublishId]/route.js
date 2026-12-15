import { NextResponse } from 'next/server';
import {
  findTask,
  readSnapshot,
  readStatus,
  descriptionToText,
} from '@/lib/yungu/snapshots';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(_request, { params }) {
  const { taskPublishId } = await params;
  const snapshot = readSnapshot('tasks.json');
  const task = findTask(snapshot, taskPublishId);

  if (!task) {
    return NextResponse.json(
      {
        ok: false,
        error: 'not_found',
        message: `本地快照里没有这条作业。可能它已提交超过 ${snapshot.retentionDays ?? 40} 天被清理，或采集器还没同步到。`,
      },
      { status: 404, headers: { 'cache-control': 'no-store' } },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      fetchedAt: snapshot.fetchedAt ?? null,
      sessionValid: readStatus().sessionValid !== false,
      retentionDays: snapshot.retentionDays ?? null,
      task: {
        taskPublishId: task.taskPublishId,
        taskId: task.taskId,
        title: task.title,
        courseName: task.courseName,
        doTaskStatus: task.doTaskStatus,
        ifTimeout: task.ifTimeout ?? null,
        deadline: task.deadline,
        deadlineTimeMillis: task.deadlineTimeMillis ?? null,
        publishTime: task.publishTime,
        // Last-submission timestamp; the detail page counts the retention
        // countdown down from it, same as the collector prunes on it.
        modifiedTime: task.modifiedTime ?? null,
        needEnclosure: task.needEnclosure ?? null,
        // `over` + `distributionType` drive whether the submit page offers the
        // no-attachment "标记为已提交" action (see mark-submitted route).
        over: task.over ?? null,
        distributionType: task.distributionType ?? null,
        unCommitedStudentCount: task.unCommitedStudentCount ?? null,
        taskTotalStudentCount: task.taskTotalStudentCount ?? null,
        // Raw HTML is rendered as-is on the detail page; descriptionText is the
        // tag-stripped copy handed to Hermes.
        taskDescription: task.taskDescription ?? '',
        descriptionText: descriptionToText(task.taskDescription),
        attachments: Array.isArray(task.attachments) ? task.attachments : [],
      },
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}
