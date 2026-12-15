import { NextResponse } from 'next/server';
import {
  scheduleSyncStatus,
  syncNextWeekSchedule,
} from '@/lib/recordingShareSchedule';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  return NextResponse.json(scheduleSyncStatus());
}

export async function POST(request) {
  let force = true;
  try {
    const body = await request.json();
    if (body && body.force === false) force = false;
  } catch {
    // 无请求体时按手动触发处理（force=true）。
  }
  const result = await syncNextWeekSchedule({ force });
  const ok = result.status === 'submitted' || result.status === 'skipped';
  return NextResponse.json(result, { status: ok ? 200 : 502 });
}