import { NextResponse } from 'next/server';
import { rsFetch, recordingShareConfig } from '@/lib/recordingShare';
import {
  transcriptsEnabled,
  TRANSCRIPTS_DISABLED_MESSAGE,
} from '@/lib/recordingShareTranscriptAccess';

export const dynamic = 'force-dynamic';

const FRIENDLY = {
  403: '当前账号不能下载这篇纪要（信用分低于 20，或没有选这门课）。',
  404: '这篇纪要不可见：每节课只有一篇公共纪要，其余稿件只有老师能看到。',
  409: '这节课还未结束，暂时不能查看纪要。',
  413: '正文超过 20 万字。',
};

export async function GET(_request, { params }) {
  if (!transcriptsEnabled()) {
    return NextResponse.json(
      { error: TRANSCRIPTS_DISABLED_MESSAGE, disabled: true },
      { status: 503 },
    );
  }

  const cfg = recordingShareConfig();
  if (!cfg.configured) {
    return NextResponse.json(
      { error: 'RECORDING_SHARE_TOKEN 未配置' },
      { status: 503 },
    );
  }

  const { id } = await params;
  if (!/^\d+$/.test(String(id))) {
    return NextResponse.json({ error: '无效的纪要 id' }, { status: 400 });
  }

  try {
    const transcript = await rsFetch(`/transcripts/${id}`);
    return NextResponse.json(transcript);
  } catch (error) {
    const status = [403, 404, 409, 413].includes(error?.status)
      ? error.status
      : 502;
    return NextResponse.json(
      {
        error: error?.message || '拉取纪要失败',
        hint: FRIENDLY[status] || null,
      },
      { status },
    );
  }
}