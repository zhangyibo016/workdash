import path from 'node:path';
import { NextResponse } from 'next/server';
import {
  isBlockedVaultPath,
  normalizeVaultPath,
  sanitizeVaultBasename,
} from '@/lib/files/vaultWrite';
import { fileExists, mkdirVaultDirectory } from '@/lib/vault';
import { triggerGbrainSync } from '@/lib/gbrainSync';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/vault/mkdir
 * JSON body { path: '<new dir relative to vault root>' } — creates the
 * directory (parents included). Each segment is sanitized client-name style;
 * Secrets/ and dot-segments are refused.
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const requested = normalizeVaultPath(body?.path);
  if (!requested) {
    return NextResponse.json({ error: 'Missing path' }, { status: 400 });
  }
  if (isBlockedVaultPath(requested)) {
    return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
  }

  // Keep only filesystem-safe segments; a name that sanitizes to nothing is
  // rejected rather than silently dropped.
  const cleanPath = requested
    .split('/')
    .map((segment) => sanitizeVaultBasename(segment))
    .join('/');
  if (!cleanPath || cleanPath.split('/').some((segment) => !segment)) {
    return NextResponse.json({ error: 'Invalid directory name' }, { status: 400 });
  }

  try {
    if (await fileExists(cleanPath)) {
      return NextResponse.json(
        { error: 'A file or folder with that name already exists' },
        { status: 409 },
      );
    }
    await mkdirVaultDirectory(cleanPath);
    triggerGbrainSync('vault-mkdir');
    return NextResponse.json({ ok: true, path: path.posix.normalize(cleanPath) });
  } catch (error) {
    if (/escapes vault root/i.test(error?.message || '')) {
      return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
    }
    console.error('Vault mkdir failed:', error);
    return NextResponse.json({ error: 'Failed to create folder' }, { status: 500 });
  }
}
