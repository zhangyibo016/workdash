import { NextResponse } from 'next/server';
import { getTaskResult } from '@/lib/yungu/client';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * The caller's own submission for one assignment.
 *
 * Yungu does not put the submitted file list on the assignment record — the
 * teacher-published attachments live in `taskDescription`/`fileList`, but what
 * *you* uploaded only comes back from `GET /api/getTaskResult?taskId=<
 * taskPublishId>`. The submit form uses the same call to refill an existing
 * submission, so this is the platform's own source for it.
 *
 * Note `taskId` must be the taskPublishId: the platform rejects the internal
 * numeric taskId with code 1039.
 */
export async function GET(_request, { params }) {
  const { taskPublishId } = await params;
  const id = String(taskPublishId ?? '').trim();
  if (!id) {
    return NextResponse.json(
      { ok: false, error: 'bad_request', message: '缺少 taskPublishId' },
      { status: 400, headers: { 'cache-control': 'no-store' } },
    );
  }

  try {
    const result = await getTaskResult(id);
    // The endpoint answers with the submission scaffold even when nothing has
    // been submitted yet, so an absent/empty fileList means "not submitted",
    // not "lookup failed".
    const files = Array.isArray(result?.fileList) ? result.fileList : [];
    return NextResponse.json(
      {
        ok: true,
        submitted: Boolean(result?.id) || files.length > 0,
        files: files.map((file) => ({
          id: file.fileId ?? file.id ?? null,
          name: file.fileName ?? file.name ?? '未命名文件',
          size: file.fileSize ?? file.size ?? null,
          url: file.fileUrl ?? file.url ?? null,
        })),
        modifiedTime: result?.modifiedTime ?? null,
      },
      { headers: { 'cache-control': 'no-store' } },
    );
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error: error.reason ?? 'lookup_failed',
        message: error.message || '读取提交记录失败',
      },
      { status: 502, headers: { 'cache-control': 'no-store' } },
    );
  }
}
