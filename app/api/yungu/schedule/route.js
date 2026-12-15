import { NextResponse } from 'next/server';
import { readSnapshot, readStatus } from '@/lib/yungu/snapshots';

export const dynamic = 'force-dynamic';

export async function GET() {
  const snapshot = readSnapshot('schedule.json');
  const days = Array.isArray(snapshot.days) ? snapshot.days : [];

  return NextResponse.json(
    {
      days,
      total: snapshot.total ?? 0,
      courses: snapshot.courses ?? 0,
      weekStart: snapshot.weekStart ?? null,
      weekEnd: snapshot.weekEnd ?? null,
      calendarName: snapshot.calendarName ?? null,
      fetchedAt: snapshot.fetchedAt,
      collectorOk: snapshot.ok,
      status: readStatus(),
      data: { content: days },
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      },
    },
  );
}
