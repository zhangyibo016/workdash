import { NextResponse } from 'next/server';
import { taskEntries, readSnapshot } from '@/lib/yungu/snapshots';
import { executeCloudSubmit } from '@/lib/yungu/submitCore';
import { triggerCollectorRun } from '@/lib/yungu/runCollector';

export const dynamic = 'force-dynamic';

const MAX_FILE_BYTES = 800 * 1024 * 1024;

const NO_STORE = { 'Cache-Control': 'no-store' };

function fail(message, status = 400, extra = {}) {
  return NextResponse.json({ ok: false, error: message, ...extra }, { status, headers: NO_STORE });
}

function findTask(taskId) {
  return taskEntries(readSnapshot('tasks.json')).find(
    (task) => String(task.taskPublishId ?? task.taskId ?? '') === taskId,
  );
}

export async function POST(request) {
  let taskId = '';
  let text = '';
  let files = [];

  try {
    const form = await request.formData();
    taskId = String(form.get('taskId') || '').trim();
    text = String(form.get('text') || '').trim();
    files = form.getAll('files').filter((item) => item && typeof item === 'object');
  } catch {
    return fail('请求格式无效，需要 multipart/form-data');
  }

  if (!taskId) return fail('缺少任务 ID');
  if (!text && files.length === 0) return fail('请填写文字内容或选择附件');

  const known = taskEntries(readSnapshot('tasks.json')).map(
    (task) => String(task.taskPublishId ?? task.taskId ?? ''),
  );
  if (known.length > 0 && !known.includes(taskId)) {
    return fail(`任务 ${taskId} 不在当前作业列表中，请先刷新`, 409);
  }

  const oversize = files.find((file) => Number(file.size) > MAX_FILE_BYTES);
  if (oversize) {
    return fail(`附件「${oversize.name}」超过 800MB 上限`, 413);
  }

  // Read every attachment into memory once: the multipart upload needs the
  // bytes as a Blob, and it keeps the upload loop free of per-file plumbing.
  const attachments = [];
  for (const file of files) {
    attachments.push({
      name: String(file.name || 'attachment'),
      type: String(file.type || 'application/octet-stream'),
      size: Number(file.size) || 0,
      buffer: Buffer.from(await file.arrayBuffer()),
    });
  }

  const task = findTask(taskId);

  try {
    const outcome = await executeCloudSubmit({ taskId, text, attachments });
    // 提交已在云谷成功：后台再跑一次采集器，让快照里的「未交」尽快翻成
    // 「已交」。不 await —— 自动采集失败不能让已成功的提交变成报错。
    triggerCollectorRun('提交作业');
    return NextResponse.json(
      {
        ok: true,
        submitted: true,
        state: 'submitted',
        taskId,
        message: '已提交到云谷',
        cloud: outcome.cloud,
        verified: outcome.verified,
      },
      { status: 200, headers: NO_STORE },
    );
  } catch (error) {
    return fail(error.message || '提交失败', error.reason === 'session_expired' ? 401 : 502, {
      state: 'submit-failed',
      reason: error.reason || 'unknown',
      code: error.code ?? null,
    });
  }
}