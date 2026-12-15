import {
  findMeetingUpload,
  updateMeetingUpload,
} from '@/lib/meetingPipeline/jobsDb';
import { jsonError } from '@/lib/meetingPipeline/uploadHelpers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/meetings/uploads/[id]/heartbeat
 * Keeps a streaming multipart session out of the 1-hour stale-upload sweep
 * while the recorder is paused or buffering a slow 5 MiB part. Here [id] is a
 * MeetingUpload id.
 */
export async function POST(_request, { params }) {
  const { id } = await params;
  const upload = await findMeetingUpload(id);
  if (!upload) return jsonError('Upload not found', 404);
  if (upload.status === 'aborted' || upload.status === 'failed') {
    return jsonError('Upload is no longer active', 409);
  }
  await updateMeetingUpload(id, { lastActivityAt: new Date() });
  return Response.json({ ok: true });
}
