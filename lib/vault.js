/**
 * lib/vault.js — Filesystem operations for the gbrain brain.
 *
 * Provides read/write/list/search/hash operations on vault Markdown files.
 * All paths are relative to the vault root (config.vaultPath).
 * Never modifies file body content — only frontmatter patching is supported.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'node:stream/promises';
import config from './config.js';

/** Folders and patterns to skip during indexing. */
const SKIP_PATTERNS = [
  /^\.obsidian/,
  /^\.trash/,
  /^\.stversions/,
  /^\.stfolder/,
  /^\.git/,
  /^Secrets\//,
  /^temp\//,
  /^Templates\//,
  /^system\/Templates\//,
  /\/\./, // hidden files/folders
];

/**
 * Resolve an absolute path from a vault-relative path.
 * @param {string} relativePath
 * @returns {string}
 */
export function resolveVaultPath(relativePath) {
  const vaultRoot = path.resolve(config.vaultPath);
  const resolvedPath = path.resolve(vaultRoot, relativePath || '.');
  if (
    resolvedPath !== vaultRoot &&
    !resolvedPath.startsWith(`${vaultRoot}${path.sep}`)
  ) {
    throw new Error('Path escapes vault root');
  }
  return resolvedPath;
}

/**
 * Convert an absolute path to a vault-relative path.
 * @param {string} absolutePath
 * @returns {string}
 */
export function toRelativePath(absolutePath) {
  return path.relative(config.vaultPath, absolutePath);
}

/**
 * Check whether a file should be skipped during indexing.
 * @param {string} relativePath - Vault-relative path
 * @returns {boolean}
 */
export function shouldSkipFile(relativePath) {
  // Must be .md
  if (!relativePath.endsWith('.md')) return true;

  // Skip known patterns
  for (const pattern of SKIP_PATTERNS) {
    if (pattern.test(relativePath)) return true;
  }

  // Skip kanban plugin files
  if (relativePath.endsWith(' Kanban.md')) return true;

  return false;
}

/**
 * Read a Markdown file from the vault.
 * @param {string} relativePath
 * @returns {Promise<string>} Raw file content
 */
export async function readNote(relativePath) {
  const fullPath = resolveVaultPath(relativePath);
  return fs.readFile(fullPath, 'utf-8');
}

export async function statNoteMtime(relativePath) {
  try {
    const stats = await fs.stat(resolveVaultPath(relativePath));
    return stats.mtime;
  } catch {
    return null;
  }
}

/**
 * Write content to a vault file (full overwrite — used by editor saves).
 * With `atomic`, the content lands via temp-file + rename so concurrent
 * readers never observe a partially written file.
 * @param {string} relativePath
 * @param {string} content
 * @param {{ atomic?: boolean }} [options]
 */
export async function writeNote(relativePath, content, { atomic = false } = {}) {
  const fullPath = resolveVaultPath(relativePath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  if (!atomic) {
    await fs.writeFile(fullPath, content, 'utf-8');
    return;
  }
  const tmpPath = `${fullPath}.tmp-${process.pid}-${crypto
    .randomBytes(6)
    .toString('hex')}`;
  try {
    await fs.writeFile(tmpPath, content, 'utf-8');
    await fs.rename(tmpPath, fullPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Compute SHA-256 hash of a string (for comparing in-memory content).
 * @param {string} content
 * @returns {string} Hex-encoded hash
 */
export function hashContent(content) {
  return crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
}

/**
 * List all Markdown files in a directory (recursive).
 * Returns vault-relative paths.
 * @param {string} [dirRelative=''] - Vault-relative directory path
 * @returns {Promise<string[]>}
 */
export async function listMarkdownFiles(dirRelative = '') {
  const dirAbsolute = resolveVaultPath(dirRelative);
  const results = [];

  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return; // Skip unreadable directories
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relative = toRelativePath(fullPath);

      if (entry.isDirectory()) {
        // Skip hidden and excluded directories
        if (entry.name.startsWith('.') || entry.name === 'Templates') continue;
        await walk(fullPath);
      } else if (entry.isFile() && !shouldSkipFile(relative)) {
        results.push(relative);
      }
    }
  }

  await walk(dirAbsolute);
  return results;
}

/**
 * List immediate children of a vault directory (non-recursive).
 * @param {string} [dirRelative='']
 * @returns {Promise<Array<{name: string, type: 'file'|'directory', path: string, size: number|null, modifiedAt: string|null}>>}
 */
export async function listDirectory(dirRelative = '') {
  const dirAbsolute = resolveVaultPath(dirRelative);
  const entries = await fs.readdir(dirAbsolute, { withFileTypes: true });

  const listed = [];
  for (const entry of entries) {
    if (shouldSkipDirectory(path.join(dirRelative, entry.name), entry))
      continue;
    let stats = null;
    try {
      stats = await fs.stat(path.join(dirAbsolute, entry.name));
    } catch {
      // Entry vanished between readdir and stat — list without metadata.
    }
    listed.push({
      name: entry.name,
      type: entry.isDirectory() ? 'directory' : 'file',
      path: path.join(dirRelative, entry.name),
      size: stats?.size ?? null,
      modifiedAt: stats?.mtime?.toISOString() ?? null,
    });
  }

  return listed.sort((a, b) => {
    // Directories first, then alphabetical
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function shouldSkipDirectory(relativePath, entry) {
  if (entry.name.startsWith('.')) return true;
  if (!entry.isDirectory()) return false;
  return SKIP_PATTERNS.some((pattern) => pattern.test(`${relativePath}/`));
}

/**
 * Check if a file exists in the vault.
 * @param {string} relativePath
 * @returns {Promise<boolean>}
 */
export async function fileExists(relativePath) {
  try {
    await fs.access(resolveVaultPath(relativePath));
    return true;
  } catch {
    return false;
  }
}

/** Stat a vault path (vault-relative). Throws like fs.stat. */
export async function statVaultPath(relativePath) {
  return fs.stat(resolveVaultPath(relativePath));
}

/**
 * Return a collision-free vault-relative path in the target directory.
 * @param {string} dirRelative
 * @param {string} filename
 * @returns {Promise<string>}
 */
export async function ensureUniqueFilename(dirRelative, filename) {
  const cleanName =
    filename
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Untitled.md';
  const ext = path.extname(cleanName) || '.md';
  const stem = path.basename(cleanName, ext);
  let candidate = path.join(dirRelative, `${stem}${ext}`);
  let counter = 2;

  while (await fileExists(candidate)) {
    candidate = path.join(dirRelative, `${stem}-${counter}${ext}`);
    counter += 1;
  }

  return candidate;
}

/**
 * Create a vault directory (parents included).
 * @param {string} dirRelative
 */
export async function mkdirVaultDirectory(dirRelative) {
  const fullPath = resolveVaultPath(dirRelative);
  await fs.mkdir(fullPath, { recursive: true });
}

/**
 * Persist an uploaded file into the vault: stream to an exclusive temp file
 * in the target directory, then publish it atomically WITHOUT overwriting —
 * collisions retry with -2/-3… suffixes (mirrors lib/exchange.js).
 * @param {string} relativePath vault-relative destination (may collide)
 * @param {import('stream').Readable} nodeStream
 * @returns {Promise<string>} vault-relative path actually written
 */
export async function writeVaultStream(relativePath, nodeStream) {
  const fullPath = resolveVaultPath(relativePath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });

  let tmpPath;
  try {
    let handle;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      tmpPath = `${fullPath}.upload-${process.pid}-${crypto
        .randomBytes(8)
        .toString('hex')}`;
      try {
        handle = await fs.open(tmpPath, 'wx', 0o644);
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    if (!handle) throw new Error('Could not create a unique upload temp file');

    try {
      await pipeline(nodeStream, handle.createWriteStream());
    } finally {
      await handle.close();
    }

    const dirRelative = path.posix.dirname(
      relativePath.split(path.sep).join('/'),
    );
    const filename = path.basename(fullPath);
    const ext = path.extname(filename);
    const stem = path.basename(filename, ext) || 'file';
    for (let counter = 0; counter < 100; counter += 1) {
      const candidate =
        counter === 0
          ? path.posix.join(dirRelative, `${stem}${ext}`)
          : path.posix.join(dirRelative, `${stem}-${counter + 1}${ext}`);
      try {
        await fs.link(tmpPath, resolveVaultPath(candidate));
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        return candidate.split(path.sep).join('/');
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    throw new Error('Could not find a non-colliding destination name');
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
}

/**
 * Delete a vault file or directory (directories recurse). Refuses to delete
 * the vault root itself.
 * @param {string} relativePath
 */
export async function deleteVaultEntry(relativePath) {
  const normalized = String(relativePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const fullPath = resolveVaultPath(normalized);
  if (fullPath === path.resolve(config.vaultPath)) {
    throw new Error('Cannot delete the vault root');
  }
  await fs.rm(fullPath, { recursive: true, force: false });
}
