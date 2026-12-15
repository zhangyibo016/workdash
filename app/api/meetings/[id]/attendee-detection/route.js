import { NextResponse } from 'next/server';
import prisma from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function parseVoiceprint(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * GET /api/meetings/[id]/attendee-detection
 *
 * Returns the calendar + voiceprint attendee evidence stored on the meeting's
 * latest processing job. This is evidence for the drawer's review UI; it never
 * modifies the note by itself.
 */
export async function GET(_request, { params }) {
  const { id } = await params;

  try {
    const meeting = await prisma.meeting.findFirst({
      where: { id, note: { deletedAt: null } },
      include: { note: { select: { filepath: true } } },
    });
    if (!meeting) {
      return NextResponse.json({ error: 'Meeting not found' }, { status: 404 });
    }

    const job = await prisma.meetingJob.findFirst({
      where: {
        outputPath: meeting.note.filepath,
        voiceprintJson: { not: null },
      },
      orderBy: [{ createdAt: 'desc' }],
      select: {
        id: true,
        voiceprintJson: true,
        confirmedAttendees: true,
        createdAt: true,
        finishedAt: true,
      },
    });

    if (!job) {
      return NextResponse.json(
        { available: false, detection: null },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const voiceprint = parseVoiceprint(job.voiceprintJson);
    const detection = voiceprint?.attendee_detection || null;

    return NextResponse.json(
      {
        available: Boolean(detection),
        jobId: job.id,
        at: voiceprint?.at || null,
        ok: voiceprint?.ok !== false,
        error: voiceprint?.error || null,
        detection,
        pendingEnrollments: Array.isArray(voiceprint?.pending_enrollments)
          ? voiceprint.pending_enrollments
          : [],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('Error fetching meeting attendee detection:', error);
    return NextResponse.json(
      { error: 'Failed to fetch attendee detection' },
      { status: 500 },
    );
  }
}
