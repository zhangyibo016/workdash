import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { postSidecarForm } from '@/lib/meetings/asrSidecar';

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

async function loadJob(meetingId) {
  const meeting = await prisma.meeting.findFirst({
    where: { id: meetingId, note: { deletedAt: null } },
    include: { note: { select: { filepath: true } } },
  });
  if (!meeting) return { error: 'Meeting not found', status: 404 };
  const job = await prisma.meetingJob.findFirst({
    where: {
      outputPath: meeting.note.filepath,
      voiceprintJson: { not: null },
    },
    orderBy: [{ createdAt: 'desc' }],
    select: { id: true, voiceprintJson: true },
  });
  if (!job) return { error: 'Voiceprint result not found', status: 404 };
  return { job, voiceprint: parseVoiceprint(job.voiceprintJson) };
}

/**
 * GET /api/meetings/[id]/voiceprint-pending
 *
 * Proposed voiceprint samples waiting for the user to confirm. The list is
 * mirrored in voiceprintJson so the drawer can render it without a second
 * sidecar call.
 */
export async function GET(_request, { params }) {
  const { id } = await params;
  try {
    const result = await loadJob(id);
    if (result.error) {
      return NextResponse.json(
        { error: result.error },
        { status: result.status },
      );
    }
    return NextResponse.json(
      {
        ok: true,
        jobId: result.job.id,
        pending: result.voiceprint?.pending_enrollments || [],
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('Error reading pending voiceprint samples:', error);
    return NextResponse.json(
      { error: 'Failed to read pending voiceprint samples' },
      { status: 500 },
    );
  }
}

/**
 * POST /api/meetings/[id]/voiceprint-pending
 * Body: { candidateId: string, action: 'confirm' | 'reject' }
 *
 * Confirming is the only path that writes a meeting cluster into a person's
 * voiceprint; rejecting drops it. The note itself is never modified here.
 */
export async function POST(request, { params }) {
  const { id } = await params;

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const candidateId = String(body?.candidateId || '').trim();
  const action = String(body?.action || '').trim();
  if (!candidateId) {
    return NextResponse.json(
      { error: 'candidateId is required' },
      { status: 400 },
    );
  }
  if (action !== 'confirm' && action !== 'reject') {
    return NextResponse.json(
      { error: "action must be 'confirm' or 'reject'" },
      { status: 400 },
    );
  }

  try {
    const result = await loadJob(id);
    if (result.error) {
      return NextResponse.json(
        { error: result.error },
        { status: result.status },
      );
    }
    const voiceprint = result.voiceprint;
    const pending = Array.isArray(voiceprint?.pending_enrollments)
      ? voiceprint.pending_enrollments
      : [];
    const entry = pending.find((row) => row.candidate_id === candidateId);
    if (!entry) {
      return NextResponse.json(
        { error: '这个声纹样本已确认、已忽略或已过期' },
        { status: 409 },
      );
    }

    try {
      await postSidecarForm(`/v1/speaker/pending/${action}`, {
        candidate_id: candidateId,
        // Elimination proposals only know the slug in the sidecar; the people
        // directory resolves the display name on the app side.
        display_name: entry.display_name || '',
      });
    } catch (error) {
      // A TTL-expired proposal is gone from the sidecar but may still be in
      // the stored payload; drop it so the drawer stops offering it.
      if (/HTTP 404/.test(error.message)) {
        const cleaned = pending.filter(
          (row) => row.candidate_id !== candidateId,
        );
        await prisma.meetingJob.update({
          where: { id: result.job.id },
          data: {
            voiceprintJson: JSON.stringify({
              ...voiceprint,
              pending_enrollments: cleaned,
            }),
          },
        });
        return NextResponse.json(
          { error: '这个声纹样本已过期', pending: cleaned },
          { status: 409 },
        );
      }
      throw error;
    }

    const updated = pending.filter((row) => row.candidate_id !== candidateId);
    await prisma.meetingJob.update({
      where: { id: result.job.id },
      data: {
        voiceprintJson: JSON.stringify({
          ...voiceprint,
          pending_enrollments: updated,
        }),
      },
    });

    return NextResponse.json({ ok: true, action, pending: updated });
  } catch (error) {
    console.error('Error updating pending voiceprint sample:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to update voiceprint sample' },
      { status: 500 },
    );
  }
}
