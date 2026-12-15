import { NextResponse } from 'next/server';
import {
  isBlockedVaultPath,
  normalizeVaultPath,
} from '@/lib/files/vaultWrite';
import { deleteVaultEntry, statVaultPath } from '@/lib/vault';
import { triggerGbrainSync } from '@/lib/gbrainSync';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * DELETE /api/vault/entry?path=<file-or-dir>
 * Removes a vault file, or a directory recursively. The vault root, Secrets/
 * and hidden segments are refused.
 */
export async function DELETE(request) {
  const { searchParams } = new URL(request.url);
  const relativePath = normalizeVaultPath(searchParams.get('path'));

  if (!relativePath) {
    return NextResponse.json(
      { error: 'Refusing to delete the vault root' },
      { status: 400 },
    );
  }
  if (isBlockedVaultPath(relativePath)) {
    return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
  }

  try {
    // Confirm the target exists (404 instead of rm's ENOENT) — the stat also
    // runs the escape guard before anything is deleted.
    await statVaultPath(relativePath);
    await deleteVaultEntry(relativePath);
    triggerGbrainSync('vault-delete');
    return NextResponse.json({ ok: true, path: relativePath });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    if (/escapes vault root|vault root/i.test(error?.message || '')) {
      return NextResponse.json({ error: 'Forbidden path' }, { status: 403 });
    }
    console.error(`Vault delete failed for ${relativePath}:`, error);
    return NextResponse.json({ error: 'Failed to delete' }, { status: 500 });
  }
}
