import { Readable } from 'stream';
import { NextResponse } from 'next/server';
import { getObjectStream } from '@/lib/meetingPipeline/storage';
import {
  findMeetingJob,
  listMeetingUploads,
} from '@/lib/meetingPipeline/jobsDb';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/meetings/jobs/[id]/audio
 * Same-origin audio proxy for the streaming recorder preview. The S3 endpoint
 * is an internal Docker hostname, so a presigned URL would not resolve in the
 * browser. Forwards Range so <audio> can seek.
 */
export async function GET(request, { params }) {
  const { id } = await params;
  const job = await findMeetingJob(id);
  if (!job) {
    return NextResponse.json(
      { error: 'Meeting job not found' },
      { status: 404 },
    );
  }

  const uploads = await listMeetingUploads(id);
  const audio = uploads
    .filter((upload) => upload.kind === 'audio')
    .sort((a, b) => a.fileIndex - b.fileIndex)[0];

  const key = job.audioKey || audio?.s3Key;
  if (!key) {
    return NextResponse.json(
      { error: 'Audio is not available yet' },
      { status: 404 },
    );
  }

  const range = request.headers.get('range') || undefined;
  let object;
  try {
    object = await getObjectStream({ key, range });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || 'Audio fetch failed' },
      { status: 502 },
    );
  }

  const headers = {
    'Content-Type': object.contentType || audio?.contentType || 'audio/webm',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=60',
  };
  if (object.contentLength != null) {
    headers['Content-Length'] = String(object.contentLength);
  }
  if (object.contentRange) {
    headers['Content-Range'] = object.contentRange;
  }
  if (object.etag) headers.ETag = object.etag;

  const body =
    object.stream?.getReader && !object.stream.pipe
      ? object.stream
      : Readable.toWeb(object.stream);

  return new Response(body, {
    status: object.contentRange ? 206 : 200,
    headers,
  });
}
