import { enqueueMeetingJob } from '@/lib/meetingPipeline/job';
import { sanitizeCalendarEvent } from '@/lib/meetings/calendarContext';
import {
  completeMultipartUpload,
  headObject,
  listParts,
  reconcileUpload,
} from '@/lib/meetingPipeline/storage';
import {
  findMeetingJob,
  listMeetingUploads,
  updateMeetingJob,
  updateMeetingUpload,
} from '@/lib/meetingPipeline/jobsDb';
import {
  UPLOAD_KIND_AUDIO,
  UPLOAD_KIND_SUPPLEMENTARY,
  expectedPartCount,
  jsonError,
} from '@/lib/meetingPipeline/uploadHelpers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const TERMINAL_STATUSES = new Set([
  'queued',
  'processing',
  'cancelled',
  'failed',
]);

function serializeJob(job) {
  return {
    id: job.id,
    audioName: job.audioName,
    audioSize: job.audioSize,
    audioFiles: job.audioFiles ?? null,
    supplementaryFiles: job.supplementaryFiles ?? null,
    participantsText: job.participantsText ?? null,
    attendeesConfirmed: Boolean(job.attendeesConfirmed),
    confirmedAttendees: job.confirmedAttendees ?? null,
    status: job.status,
    step: job.step,
    error: job.error,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

/**
 * Complete a single multipart upload using S3-authoritative part list.
 * Returns the reconciled status. Idempotent: if already uploaded, no-ops.
 */
async function completeOneMultipartUpload(upload) {
  if (upload.status === 'uploaded') return upload;

  const isStreaming = upload.expectedSize === 0;

  // A prior CompleteMultipartUpload may have won — check for the final object.
  const head = await headObject({ key: upload.s3Key });
  if (
    head.exists &&
    (head.contentLength == null ||
      isStreaming ||
      head.contentLength === upload.expectedSize)
  ) {
    const updated = await updateMeetingUpload(upload.id, {
      status: 'uploaded',
      expectedSize:
        isStreaming && head.contentLength != null
          ? head.contentLength
          : upload.expectedSize,
      lastActivityAt: new Date(),
    });
    return { ...updated, _finalSize: head.contentLength };
  }

  // ListParts is authoritative — the DB parts may have a stale ETag from a retry race.
  const parts = await listParts({
    key: upload.s3Key,
    uploadId: upload.multipartUploadId,
  });

  if (!parts.length) {
    throw new Error(`Multipart upload ${upload.id} has no parts`);
  }
  if (!parts.every((p, i) => p.partNumber === i + 1)) {
    throw new Error(`Multipart upload ${upload.id} has a part gap`);
  }

  // Streaming sessions did not know the final size at init: derive it from
  // the parts S3 actually received.
  const actualSize = parts.reduce((sum, p) => sum + (p.size || 0), 0);
  if (!isStreaming) {
    const expected = expectedPartCount(upload.expectedSize);
    if (parts.length !== expected) {
      throw new Error(
        `Incomplete multipart upload ${upload.id}: ${parts.length}/${expected} parts`,
      );
    }
  }

  await completeMultipartUpload({
    key: upload.s3Key,
    uploadId: upload.multipartUploadId,
    parts: parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })),
  });

  // Sync DB parts from S3's authoritative list (fixes retry-race ETag skew).
  const partsJson = {};
  for (const p of parts) {
    partsJson[String(p.partNumber)] = {
      partNumber: p.partNumber,
      etag: p.etag,
      size: p.size,
    };
  }
  const updated = await updateMeetingUpload(upload.id, {
    status: 'uploaded',
    expectedSize: isStreaming ? actualSize : upload.expectedSize,
    parts: partsJson,
    lastActivityAt: new Date(),
  });
  return { ...updated };
}

/**
 * POST /api/meetings/uploads/[id]/complete
 * Bodyless. Validates every upload, completes multipart sessions using S3's
 * ListParts as authoritative, then flips the job to queued + enqueues.
 * Terminal-idempotent: a job already queued/processed/cancelled/failed is
 * returned as-is without re-enqueuing. Here [id] is a MeetingJob id.
 */
export async function POST(request, { params }) {
  const { id: jobId } = await params;

  // Optional body: the streaming recorder finalizes at stop with
  // `enqueue:false` (object ready, job waits for subject confirmation), then
  // calls again with `enqueue:true` + subject/participants.
  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    body = {};
  }
  const enqueue = body.enqueue !== false;

  const job = await findMeetingJob(jobId);
  if (!job) return jsonError('Job not found', 404);

  // Terminal idempotency: never re-enqueue a job that already moved on.
  if (TERMINAL_STATUSES.has(job.status)) {
    return Response.json(serializeJob(job), { status: 200 });
  }

  const uploads = await listMeetingUploads(jobId);
  if (!uploads.length) {
    return jsonError('Job has no uploads to complete', 400);
  }

  // Move the job to completing. Child statuses change individually: single-PUT
  // uploads stay `uploaded`; only multipart uploads in `uploading` transit
  // through `completing` → `uploaded`.
  await updateMeetingJob(jobId, { status: 'completing', step: 'completing' });

  try {
    for (const upload of uploads) {
      if (upload.mode === 'multipart') {
        // Already-completed uploads must stay `uploaded`; the second complete
        // call (subject confirmation) re-enqueues without touching them.
        if (upload.status !== 'uploaded') {
          await updateMeetingUpload(upload.id, {
            status: 'completing',
            lastActivityAt: new Date(),
          });
          await completeOneMultipartUpload(upload);
        }
      } else {
        // Single-PUT uploads must already be `uploaded`; reconcile if unsure.
        if (upload.status !== 'uploaded') {
          const verdict = await reconcileUpload(upload);
          if (verdict.status === 'uploaded') {
            await updateMeetingUpload(upload.id, { status: 'uploaded' });
          } else {
            throw new Error(
              `Single upload ${upload.id} not ready (status: ${verdict.status})`,
            );
          }
        }
      }
    }

    // Build the JSON arrays the existing ASR pipeline reads.
    const refreshed = await listMeetingUploads(jobId);
    const audioFiles = refreshed
      .filter((u) => u.kind === UPLOAD_KIND_AUDIO)
      .sort((a, b) => a.fileIndex - b.fileIndex)
      .map((u) => ({
        key: u.s3Key,
        name: u.originalName,
        size: u.expectedSize,
        type: u.contentType,
        index: u.fileIndex,
      }));
    const supplementaryFiles = refreshed
      .filter((u) => u.kind === UPLOAD_KIND_SUPPLEMENTARY)
      .sort((a, b) => a.fileIndex - b.fileIndex)
      .map((u) => ({
        key: u.s3Key,
        name: u.originalName,
        size: u.expectedSize,
        type: u.contentType,
        index: u.fileIndex,
      }));

    const audioSize = audioFiles.reduce(
      (sum, file) => sum + (file.size || 0),
      0,
    );

    const metadataPatch = {};
    if (typeof body.subject === 'string') {
      metadataPatch.subject = body.subject.trim() || null;
    }
    if (typeof body.participantsText === 'string') {
      metadataPatch.participantsText = body.participantsText.trim() || null;
    }
    if (Array.isArray(body.attendees)) {
      metadataPatch.confirmedAttendees = [
        ...new Set(
          body.attendees
            .map((name) => String(name ?? '').trim())
            .filter(Boolean),
        ),
      ];
      metadataPatch.attendeesConfirmed =
        typeof body.attendeesConfirmed === 'boolean'
          ? body.attendeesConfirmed
          : metadataPatch.confirmedAttendees.length > 0;
    } else if (typeof body.attendeesConfirmed === 'boolean') {
      metadataPatch.attendeesConfirmed = body.attendeesConfirmed;
    }
    if (body.recordedAt) {
      const parsed = new Date(body.recordedAt);
      if (!Number.isNaN(parsed.getTime())) metadataPatch.recordedAt = parsed;
    }
    if (typeof body.topicHint === 'string') {
      metadataPatch.topicHint = body.topicHint.trim().slice(0, 80) || null;
    }
    if (body.calendarEvent) {
      const event = sanitizeCalendarEvent(body.calendarEvent);
      if (event) {
        metadataPatch.calendarEventId = event.id || null;
        metadataPatch.calendarEventJson = event;
      }
    }

    if (!enqueue) {
      // The audio object is complete and playable, but the user has not
      // confirmed the subject yet. Keep it out of the worker queue and out of
      // failed-job cleanup until they submit or discard it.
      const held = await updateMeetingJob(jobId, {
        audioFiles,
        supplementaryFiles,
        audioSize,
        ...metadataPatch,
        status: 'uploaded',
        step: 'awaiting-confirmation',
      });
      console.log('[meeting-upload] streaming upload finalized (held)', {
        jobId,
        audioCount: audioFiles.length,
        audioSize,
      });
      return Response.json(serializeJob(held), { status: 200 });
    }

    const updated = await updateMeetingJob(jobId, {
      audioFiles,
      supplementaryFiles,
      audioSize,
      ...metadataPatch,
      status: 'queued',
      step: 'queued',
    });

    enqueueMeetingJob();

    console.log('[meeting-upload] submission completed', {
      jobId,
      audioCount: audioFiles.length,
      suppCount: supplementaryFiles.length,
    });

    return Response.json(serializeJob(updated), { status: 202 });
  } catch (error) {
    console.error('[meeting-upload] complete failed', {
      jobId,
      error: error.message,
    });
    await updateMeetingJob(jobId, {
      status: 'failed',
      step: 'failed',
      error: `Completion failed: ${error.message}`,
      finishedAt: new Date(),
    });
    return jsonError(`Completion failed: ${error.message}`, 500);
  }
}
