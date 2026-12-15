import { NextResponse } from 'next/server';
import {
  isHiddenArtifact,
  listArtifactsDirectory,
  normalizeArtifactPath,
} from '@/lib/artifacts';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/artifacts/list?path=…
 * Lists immediate children of a Hermes-cache (产物) directory. Read-only
 * surface — there are intentionally no upload/delete routes here.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const relativePath = normalizeArtifactPath(searchParams.get('path'));

  if (isHiddenArtifact(relativePath)) {
    return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
  }

  try {
    const entries = await listArtifactsDirectory(relativePath);
    return NextResponse.json({ path: relativePath, entries });
  } catch (error) {
    if (/escapes artifacts root/i.test(error?.message || '')) {
      return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
    }
    if (error?.code === 'ENOENT') {
      return NextResponse.json({ error: 'Directory not found' }, { status: 404 });
    }
    console.error('Error listing artifacts directory:', error);
    return NextResponse.json(
      { error: 'Failed to list directory' },
      { status: 500 },
    );
  }
}
