/**
 * lib/fetch/paths.js — where a captured note goes in the vault.
 *
 * Split out of lib/fetch/store.js so the policy is testable without a database:
 * most sources append a fresh file per click, while a source that keeps
 * cumulative pages (钉钉 writes one page per conversation per day) names the exact
 * file it wants rewritten. That request comes out of an adapter, so it is treated
 * as an instruction, not as data: it is honoured only while it stays a relative
 * `.md` inside the source's own directory.
 */

import path from 'node:path';
import { ensureUniqueFilename } from '@/lib/vault';

/** @returns {boolean} true when an adapter may write to `relativePath` as-is. */
export function isOwnPage(dir, relativePath) {
  const declared = String(relativePath || '');
  if (!declared || path.isAbsolute(declared)) return false;
  if (!declared.endsWith('.md')) return false;
  if (declared.split('/').includes('..')) return false;
  return declared.startsWith(`${String(dir || '')}/`);
}

/**
 * @param {{dir: string, title?: string, relativePath?: string}} result
 * @returns {Promise<string>} vault-relative path to write
 */
export async function resolveTargetPath(result) {
  if (isOwnPage(result.dir, result.relativePath)) return result.relativePath;

  // Titles become filenames, so cap them: a scraped <title> or a long group name
  // can be arbitrarily long and would blow past the filesystem's name limit.
  const filename = `${String(result.title || 'Untitled').slice(0, 120)}.md`;
  return ensureUniqueFilename(result.dir, filename);
}
