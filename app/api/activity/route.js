import { NextResponse } from 'next/server';
import { noteActivity } from '@/lib/activity';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' };

export async function POST() {
  noteActivity(Date.now());
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
