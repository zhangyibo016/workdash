import path from 'node:path';
import { Readable } from 'node:stream';
import { NextResponse } from 'next/server';
import {
  isBlockedVaultPath,
  normalizeVaultPath,
  sanitizeVaultBasename,
} from '@/lib/files/vaultWrite';
import { statVaultPath, writeVaultStream } from '@/lib/vault';
import { triggerGbrainSync } from '@/lib/gbrainSync';
import config from '@/lib/config';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const STREAM_THRESHOLD_BYTES = 8 * 1024 * 1024;

/**
 * POST /api/vault/upload?path=<target dir>
 * multipart/form-data with a `file` field. Stores the file in the vault
 * (never overwrites — collisions get a -2 suffix). Pure drop, no processing.
 */
export async function POST(request) {
  const { searchParams } = new URL(request.url);
  const targetDir = normalizeVaultPath(searchParams.get('path'));

  if (isBlockedVaultPath(targetDir)) {
    return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { error: 'Expected multipart form data' },
      { status: 400 },
    );
  }

  const file = form.get('file');
  if (!file || typeof file === 'string') {
    return NextResponse.json({ error: 'Missing file field' }, { status: 400 });
  }
  if (file.size > config.vaultUploadMaxBytes) {
    return NextResponse.json(
      {
        error: `File exceeds the ${Math.round(config.vaultUploadMaxBytes / 1048576)}MB upload cap`,
      },
      { status: 413 },
    );
  }

  // The browser only ever uploads into a directory it is listing; refuse
  // targets that vanished or are files (empty targetDir = vault root).
  if (targetDir) {
    try {
      const dirStats = await statVaultPath(targetDir);
      if (!dirStats.isDirectory()) {
        return NextResponse.json(
          { error: 'Target is not a directory' },
          { status: 400 },
        );
      }
    } catch {
      return NextResponse.json(
        { error: 'Target directory not found' },
        { status: 404 },
      );
    }
  }

  let relativePath;
  try {
    // Safe filename: basename only, no directory components from the client.
    const cleanName = sanitizeVaultBasename(path.basename(file.name || 'file'));
    if (!cleanName) {
      return NextResponse.json({ error: 'Invalid filename' }, { status: 400 });
    }
    relativePath = path.posix.join(targetDir, cleanName);

    if (file.size > STREAM_THRESHOLD_BYTES) {
      // Large uploads: stream the web File body to disk instead of buffering
      // it in the formData blob.
      relativePath = await writeVaultStream(
        relativePath,
        Readable.fromWeb(file.stream()),
      );
    } else {
      const buffer = Buffer.from(await file.arrayBuffer());
      relativePath = await writeVaultStream(relativePath, Readable.from(buffer));
    }
    triggerGbrainSync('vault-upload');
  } catch (error) {
    if (/escapes vault root/i.test(error?.message || '')) {
      return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
    }
    console.error('Vault upload failed:', error);
    return NextResponse.json({ error: 'Upload failed' }, { status: 500 });
  }

  return NextResponse.json({ ok: true, path: relativePath, size: file.size });
}
