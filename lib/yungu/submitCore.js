import {
  buildSubmitPayload,
  getTaskResult,
  submitTaskResult,
  uploadTaskFile,
} from '@/lib/yungu/client';
import { findTask, readSnapshot } from '@/lib/yungu/snapshots';

/**
 * 云谷提交的共享核心。
 *
 * 浏览器提交路由 (/api/yungu/submit) 和 AI 提交确认
 * (/api/yungu/submit/decision) 都用这一份实现，避免同一份逻辑在两处
 * 各写一遍然后漂移。它只管"已经获准"的那一下云谷调用，不负责鉴权、
 * 不负责人工闸门 —— 闸门在调用方。
 *
 * `attachments` 是已读进内存的字节：
 *   { name, type, buffer: Buffer }
 */
export async function executeCloudSubmit({ taskId, text = '', attachments = [] }) {
  const task = findTask(readSnapshot('tasks.json'), taskId);
  if (!task) {
    const error = new Error(`任务 ${taskId} 不在当前作业列表中，请先刷新`);
    error.reason = 'unknown_task';
    throw error;
  }

  // 读提交脚手架拿到 stuId（平台要求的创作人，否则会回答"请选择创作人"），
  // 也让失效会话在传任何附件之前就失败。
  const scaffold = await getTaskResult(taskId);
  const stuId = scaffold?.stuId ?? task?.stuId ?? null;
  if (!stuId) {
    const error = new Error('无法确认云谷学生身份，已中止提交（未上传任何附件）');
    error.reason = 'no_stu_id';
    throw error;
  }

  const uploaded = [];
  for (const attachment of attachments) {
    uploaded.push(
      await uploadTaskFile({
        buffer: attachment.buffer,
        name: attachment.name,
        type: attachment.type,
      }),
    );
  }

  const payload = buildSubmitPayload({
    taskPublishId: taskId,
    text,
    fileList: uploaded,
    courseId: task?.courseId || 0,
    stuId,
    distributioType: scaffold?.distributioType ?? task?.distributioType ?? 1,
  });
  const result = await submitTaskResult(payload);
  const stored = await getTaskResult(taskId).catch(() => null);
  return {
    state: 'submitted',
    taskId,
    cloud: {
      code: result.code,
      uploaded: uploaded.map((file) => ({
        fileId: file.fileId,
        fileName: file.fileName,
        type: file.type,
      })),
    },
    verified: stored
      ? {
          content: stored.content ?? null,
          fileCount: Array.isArray(stored.fileList) ? stored.fileList.length : 0,
          fileNames: Array.isArray(stored.fileList)
            ? stored.fileList.map((f) => f.fileName)
            : [],
          doTaskStatus: task?.doTaskStatus ?? null,
        }
      : null,
  };
}