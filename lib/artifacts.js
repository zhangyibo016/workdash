/**
 * lib/artifacts.js — Read-only file operations over the Hermes cache dir
 * (config.hermesCachePath, host ~/.hermes/cache), surfaced as the 产物
 * shortcut on the /files page. All paths are relative to that root; escape
 * attempts throw like lib/vault.js / lib/exchange.js. Dot-names are hidden
 * the same way the exchange browser hides them.
 */

import fs from 'fs/promises';
import path from 'path';
import config from './config.js';

/** Normalize a client artifacts path: posix separators, no leading slash. */
export function normalizeArtifactPath(value) {
  if (!value) return '';
  return value.replace(/\\/g, '/').replace(/^\/+/, '');
}

/** True when any path segment is a dot-name (hidden). */
export function isHiddenArtifact(relativePath) {
  return relativePath.split('/').some((segment) => segment.startsWith('.'));
}

/**
 * Resolve an absolute path inside the artifacts root, refusing escapes.
 * @param {string} relativePath
 * @returns {string}
 */
export function resolveArtifactPath(relativePath) {
  const root = path.resolve(config.hermesCachePath);
  const resolved = path.resolve(root, relativePath || '.');
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error('Path escapes artifacts root');
  }
  return resolved;
}

/** Stat an artifacts path (artifacts-relative). Throws like fs.stat. */
export async function statArtifactPath(relativePath) {
  return fs.stat(resolveArtifactPath(relativePath));
}

/**
 * List immediate children of an artifacts directory (non-recursive),
 * directories first, dot-names hidden — same shape as listExchangeDirectory.
 * @param {string} [dirRelative='']
 * @returns {Promise<Array<{name: string, type: 'file'|'directory', path: string, size: number|null, modifiedAt: string|null}>>}
 */
export async function listArtifactsDirectory(dirRelative = '') {
  const dirAbsolute = resolveArtifactPath(dirRelative);
  const entries = await fs.readdir(dirAbsolute, { withFileTypes: true });

  const listed = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const entryPath = path.join(dirRelative, entry.name);
    if (isHiddenArtifact(entryPath)) continue;
    let stats = null;
    try {
      stats = await fs.stat(path.join(dirAbsolute, entry.name));
    } catch {
      // Entry vanished between readdir and stat — list without metadata.
    }
    listed.push({
      name: entry.name,
      type: entry.isDirectory() ? 'directory' : 'file',
      path: entryPath.split(path.sep).join('/'),
      size: stats?.size ?? null,
      modifiedAt: stats?.mtime?.toISOString() ?? null,
    });
  }

  listed.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return listed;
}
