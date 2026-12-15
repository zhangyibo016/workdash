import { NextResponse } from 'next/server';
import { readSnapshot } from '@/lib/yungu/snapshots';
import { listMeetingSubjects } from '@/lib/meetings/subjects';
import { loadSubjectAliases } from '@/lib/meetings/subjectMapping';
import { resolveSubjectForRecording } from '@/lib/meetings/currentSubject';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/meetings/current-subject?at=<ISO timestamp>
 *
 * Which lesson was in progress at `at` (default: now), resolved against the
 * yungu timetable snapshot and matched to a subject folder under `yungu/`.
 * Used by the meeting recorder to pre-select the subject when the user stops.
 *
 * `at` is normally the recording START time, so a clip that runs into the
 * break still files under the class it was started in.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const atParam = searchParams.get('at');

  let at = new Date();
  if (atParam) {
    const parsed = new Date(atParam);
    if (Number.isNaN(parsed.getTime())) {
      return NextResponse.json(
        { error: 'Invalid "at" timestamp' },
        { status: 400 },
      );
    }
    at = parsed;
  }

  const schedule = readSnapshot('schedule.json');
  const subjects = await listMeetingSubjects();
  const aliases = loadSubjectAliases();
  const resolved = resolveSubjectForRecording(schedule, at, subjects, aliases);

  return NextResponse.json(
    {
      ...resolved,
      at: at.toISOString(),
      subjectsAvailable: subjects.length,
      scheduleFetchedAt: schedule?.fetchedAt ?? null,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
