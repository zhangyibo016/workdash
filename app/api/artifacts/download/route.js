import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import {
  isHiddenArtifact,
  normalizeArtifactPath,
  resolveArtifactPath,
} from '@/lib/artifacts';
import { CONTENT_TYPES } from '@/lib/exchange';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function contentDisposition(filename) {
  const fallback = filename.replace(/[^\w. -]/g, '_');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * GET /api/artifacts/download?path=…
 * Streams a single Hermes-cache (产物) file as an attachment. Read-only.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const relativePath = normalizeArtifactPath(searchParams.get('path'));

  if (!relativePath) {
    return NextResponse.json(
      { error: 'Missing path parameter' },
      { status: 400 },
    );
  }
  if (isHiddenArtifact(relativePath)) {
    return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
  }

  let fullPath;
  try {
    fullPath = resolveArtifactPath(relativePath);
  } catch {
    return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
  }

  let stats;
  try {
    stats = await fs.stat(fullPath);
  } catch {
    return NextResponse.json({ error: 'File not found' }, { status: 404 });
  }

  if (!stats.isFile()) {
    return NextResponse.json(
      { error: 'Directory download is not supported' },
      { status: 400 },
    );
  }

  const filename = path.basename(fullPath);
  const contentType =
    CONTENT_TYPES[path.extname(filename).toLowerCase()] ||
    'application/octet-stream';

  const stream = new ReadableStream({
    start(controller) {
      const nodeStream = createReadStream(fullPath);
      nodeStream.on('data', (chunk) => controller.enqueue(chunk));
      nodeStream.on('end', () => controller.close());
      nodeStream.on('error', (error) => controller.error(error));
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(stats.size),
      'Content-Disposition': contentDisposition(filename),
      'Cache-Control': 'no-store',
    },
  });
}
