import { NextResponse } from 'next/server';
import {
  importStatus,
  syncRecordingShareTranscripts,
} from '@/lib/recordingShareImport';
import {
  transcriptsEnabled,
  TRANSCRIPTS_DISABLED_MESSAGE,
} from '@/lib/recordingShareTranscriptAccess';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  return NextResponse.json(importStatus());
}

export async function POST(request) {
  if (!transcriptsEnabled()) {
    return NextResponse.json(
      { error: TRANSCRIPTS_DISABLED_MESSAGE, disabled: true },
      { status: 503 },
    );
  }

  let force = true;
  try {
    const body = await request.json();
    if (body && body.force === false) force = false;
  } catch {
    // 无请求体时按手动触发处理。
  }
  const result = await syncRecordingShareTranscripts({ force });
  const ok = result.status === 'ok' || result.status === 'skipped';
  return NextResponse.json(result, { status: ok ? 200 : 502 });
}
