import { NextResponse } from 'next/server';
import { listMeetingSubjects } from '@/lib/meetings/subjects';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/meetings/subjects
 *
 * Subject options for the meeting uploader/recorder, derived from the course
 * folders in the vault's `yungu/` directory (kept in sync by the yungu bridge).
 *
 * Picking a subject files the finished note under `Class Summary/<subject>/`;
 * leaving it unset keeps the note in the regular `meetings/` folder.
 */
export async function GET() {
  return Response.json({ subjects: await listMeetingSubjects() });
}
