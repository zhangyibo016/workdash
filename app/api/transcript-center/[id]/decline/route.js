import { NextResponse } from 'next/server';
import { rsFetch, recordingShareConfig } from '@/lib/recordingShare';

export const dynamic = 'force-dynamic';

const FRIENDLY = {
  403: '这不是你的任务。',
  404: '任务不存在。',
  409: '现在不能请假：可能离上课不足 12 小时、已经交过稿，或请假已在等老师批准。',
};

export async function POST(_request, { params }) {
  const cfg = recordingShareConfig();
  if (!cfg.configured) {
    return NextResponse.json(
      { error: 'RECORDING_SHARE_TOKEN 未配置' },
      { status: 503 },
    );
  }

  const { id } = await params;
  if (!/^\d+$/.test(String(id))) {
    return NextResponse.json({ error: '无效的任务 id' }, { status: 400 });
  }

  try {
    const result = await rsFetch(`/tasks/${id}/decline`, {
      method: 'POST',
      timeout: 20000,
    });
    return NextResponse.json(result ?? { ok: true });
  } catch (error) {
    const status = [403, 404, 409].includes(error?.status)
      ? error.status
      : 502;
    return NextResponse.json(
      {
        error: error?.message || '请假失败',
        hint: FRIENDLY[status] || null,
      },
      { status },
    );
  }
}