import prisma from '@/lib/db';

function withoutUndefined(data) {
  return Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined),
  );
}

export async function createMeetingJob(data) {
  return prisma.meetingJob.create({
    data: {
      audioName: data.audioName,
      audioSize: data.audioSize,
      audioKey: data.audioKey ?? null,
      audioFiles: data.audioFiles ?? null,
      supplementaryFiles: data.supplementaryFiles ?? null,
      status: data.status || 'queued',
      step: data.step || null,
      participantsText: data.participantsText ?? null,
      attendeesConfirmed: Boolean(data.attendeesConfirmed),
      confirmedAttendees: Array.isArray(data.confirmedAttendees)
        ? data.confirmedAttendees
        : null,
      uploadSubmissionId: data.uploadSubmissionId ?? null,
      subject: data.subject ?? null,
      recordedAt: data.recordedAt ?? null,
      topicHint: data.topicHint ?? null,
      calendarEventId: data.calendarEventId ?? null,
      calendarEventJson: data.calendarEventJson ?? null,
    },
  });
}

export async function updateMeetingJob(id, data) {
  return prisma.meetingJob.update({
    where: { id },
    data:
      Object.keys(withoutUndefined(data)).length > 0
        ? withoutUndefined(data)
        : { updatedAt: new Date() },
  });
}

export async function findMeetingJob(id) {
  return prisma.meetingJob.findUnique({
    where: { id },
    include: { uploads: true },
  });
}

export async function findJobBySubmissionId(submissionId) {
  return prisma.meetingJob.findFirst({
    where: { uploadSubmissionId: submissionId },
    include: {
      uploads: { orderBy: [{ kind: 'asc' }, { fileIndex: 'asc' }] },
    },
    orderBy: { createdAt: 'desc' },
  });
}

export async function listMeetingJobs({
  activeOnly = false,
  recentCutoff,
  limit = 100,
} = {}) {
  return prisma.meetingJob.findMany({
    where: activeOnly
      ? {
          OR: [
            {
              status: {
                in: ['queued', 'processing', 'uploading', 'completing'],
              },
            },
            ...(recentCutoff ? [{ createdAt: { gte: recentCutoff } }] : []),
          ],
        }
      : undefined,
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

export async function listProcessingMeetingJobs() {
  return prisma.meetingJob.findMany({
    where: { status: 'processing' },
    orderBy: { createdAt: 'asc' },
  });
}

export async function markQueuedJobsFailed() {
  await prisma.meetingJob.updateMany({
    where: {
      status: 'processing',
      opencodeSessionId: null,
      OR: [
        { audioKey: { not: null } },
        { audioFiles: { not: null } },
        { pass1Json: { not: null } },
        { asrTaskId: { not: null } },
        { asrTaskIds: { not: null } },
      ],
    },
    data: {
      status: 'queued',
      step: 'queued',
      error: null,
      finishedAt: null,
    },
  });
  await prisma.meetingJob.updateMany({
    where: { status: 'processing' },
    data: {
      status: 'failed',
      step: 'failed',
      error: 'Container restarted mid-job',
      finishedAt: new Date(),
    },
  });
}

function hasAudioFiles(job) {
  return Array.isArray(job?.audioFiles) && job.audioFiles.length > 0;
}

export async function claimQueuedMeetingJob() {
  const job = await prisma.meetingJob.findFirst({
    where: {
      status: 'queued',
      OR: [
        { audioKey: { not: null } },
        { audioFiles: { not: null } },
        { pass1Json: { not: null } },
      ],
    },
    orderBy: { createdAt: 'asc' },
  });
  if (!job) return null;

  const claimed = await prisma.meetingJob.updateMany({
    where: { id: job.id, status: 'queued' },
    data: {
      status: 'processing',
      step: 'queued',
      startedAt: job.startedAt || new Date(),
      error: null,
    },
  });
  if (claimed.count === 0) return null;
  return findMeetingJob(job.id);
}

export async function cancelMeetingJob(id) {
  const updated = await prisma.meetingJob.updateMany({
    where: {
      id,
      status: { in: ['queued', 'processing', 'uploading', 'completing'] },
    },
    data: {
      status: 'cancelled',
      step: 'cancelled',
      error: 'Cancelled by user',
      finishedAt: new Date(),
    },
  });
  if (updated.count === 0) return null;
  return findMeetingJob(id);
}

export async function requeueMeetingJob(id) {
  const updated = await prisma.meetingJob.updateMany({
    where: {
      id,
      status: { in: ['failed', 'cancelled'] },
      OR: [
        { audioKey: { not: null } },
        { audioFiles: { not: null } },
        { pass1Json: { not: null } },
      ],
    },
    data: {
      status: 'queued',
      step: 'queued',
      error: null,
      finishedAt: null,
      startedAt: null,
    },
  });
  if (updated.count === 0) return null;
  return findMeetingJob(id);
}

export async function listOrphanedAudioJobs(olderThanMs = 24 * 60 * 60 * 1000) {
  const cutoff = new Date(Date.now() - olderThanMs);
  return prisma.meetingJob.findMany({
    where: {
      OR: [
        // Stopped streaming takes that were never confirmed/submitted.
        { status: 'uploaded', updatedAt: { lte: cutoff } },
        {
          status: { in: ['failed', 'cancelled'] },
          finishedAt: { lte: cutoff },
        },
      ],
      AND: [
        { OR: [{ audioKey: { not: null } }, { audioFiles: { not: null } }] },
      ],
    },
    orderBy: { createdAt: 'asc' },
  });
}

function audioKeysFromJobs(jobs) {
  const keys = [];
  for (const job of jobs) {
    if (job.audioKey) keys.push(job.audioKey);
    if (hasAudioFiles(job)) {
      for (const file of job.audioFiles) {
        if (file?.key) keys.push(file.key);
      }
    }
  }
  return keys.filter(Boolean);
}

export async function listActiveAudioKeys() {
  const jobs = await prisma.meetingJob.findMany({
    where: {
      // 'uploaded' = streaming take finalized at stop but waiting for the user
      // to confirm subject; its object must survive a container restart.
      status: { in: ['queued', 'processing', 'uploaded'] },
      OR: [{ audioKey: { not: null } }, { audioFiles: { not: null } }],
    },
    select: { audioKey: true, audioFiles: true },
  });
  return audioKeysFromJobs(jobs);
}

export async function listRecentlyFinishedAudioKeys(
  withinMs = 24 * 60 * 60 * 1000,
) {
  const cutoff = new Date(Date.now() - withinMs);
  const jobs = await prisma.meetingJob.findMany({
    where: {
      status: { in: ['failed', 'cancelled'] },
      OR: [{ audioKey: { not: null } }, { audioFiles: { not: null } }],
      finishedAt: { gt: cutoff },
    },
    select: { audioKey: true, audioFiles: true },
  });
  return audioKeysFromJobs(jobs);
}

// ─── MeetingUpload helpers (autochunking upload lifecycle) ───────────────────

export async function createMeetingUploads(jobId, records) {
  return prisma.meetingUpload.createMany({
    data: records.map((record) => ({
      jobId,
      kind: record.kind,
      fileIndex: record.fileIndex,
      originalName: record.originalName,
      contentType: record.contentType,
      expectedSize: record.expectedSize,
      s3Key: record.s3Key ?? null,
      multipartUploadId: record.multipartUploadId ?? null,
      mode: record.mode ?? 'single',
      status: record.status ?? 'pending',
      parts: record.parts ?? null,
    })),
  });
}

export async function findMeetingUpload(id) {
  return prisma.meetingUpload.findUnique({ where: { id } });
}

export async function listMeetingUploads(jobId) {
  return prisma.meetingUpload.findMany({
    where: { jobId },
    orderBy: [{ kind: 'asc' }, { fileIndex: 'asc' }],
  });
}

export async function updateMeetingUpload(id, data) {
  return prisma.meetingUpload.update({
    where: { id },
    data: withoutUndefined(data),
  });
}

export async function upsertUploadPart(uploadId, partNumber, etag, size) {
  const upload = await prisma.meetingUpload.findUnique({
    where: { id: uploadId },
    select: { parts: true },
  });
  if (!upload) throw new Error(`MeetingUpload not found: ${uploadId}`);
  const parts = { ...(upload.parts || {}) };
  parts[String(partNumber)] = { partNumber, etag, size };
  return prisma.meetingUpload.update({
    where: { id: uploadId },
    data: {
      parts,
      lastActivityAt: new Date(),
      status: 'uploading',
    },
  });
}

export async function listStaleUploadJobs(ttlMs) {
  const cutoff = new Date(Date.now() - ttlMs);
  return prisma.meetingJob.findMany({
    where: {
      status: { in: ['uploading', 'completing'] },
      uploads: { some: { lastActivityAt: { lt: cutoff } } },
    },
    include: { uploads: true },
    orderBy: { createdAt: 'asc' },
  });
}
