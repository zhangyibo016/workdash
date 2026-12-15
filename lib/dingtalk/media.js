/**
 * lib/dingtalk/media.js — resolve a DingTalk message attachment to a local
 * file so both the media proxy route and the MCP read tool can use it.
 *
 * Downloading goes through the `dws` CLI and is cached on disk by resource id,
 * because dws is slow and the same asset is often requested repeatedly (inline
 * preview, then open, then the agent reading it).
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { query } from './db';

// Path to the dws CLI (https://github.com/DingTalk-Real-AI/dingtalk-workspace-tool).
// Required — no default, so a missing install fails fast with a clear error.
const DWS_PATH = process.env.DWS_PATH || 'dws';
export const MEDIA_DIR =
  process.env.DINGTALK_MEDIA_DIR || '/data/dingtalk-media';
export const RESOURCE_RE = /^[@$]?[\w$/=.-]{4,240}$/;

export const CONTENT_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  amr: 'audio/amr',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  zip: 'application/zip',
};

const INLINE_TYPES = new Set([
  'image',
  'audio',
  'video',
  'application/pdf',
]);

export function contentTypeForFilename(filename) {
  const ext = path.extname(String(filename || '')).slice(1).toLowerCase();
  return CONTENT_TYPES[ext] || 'application/octet-stream';
}

export function isInlineType(contentType) {
  const base = String(contentType || '').split('/')[0];
  return INLINE_TYPES.has(contentType) || INLINE_TYPES.has(base);
}

export function dwsRun(args) {
  return new Promise((resolve, reject) => {
    execFile(
      DWS_PATH,
      args,
      {
        timeout: 90_000,
        env: { ...process.env, HOME: process.env.HOME || '/root' },
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr?.trim() || error.message));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

function cacheKey(resourceId) {
  return String(resourceId).replace(/^[@$]/, '').replace(/[^\w.-]/g, '_');
}

async function findCached(key) {
  try {
    const metaPath = path.join(MEDIA_DIR, `${key}.json`);
    if (existsSync(metaPath)) {
      const meta = JSON.parse(await readFile(metaPath, 'utf8'));
      const filePath = path.join(MEDIA_DIR, meta.file);
      if (existsSync(filePath)) return { filePath, filename: meta.filename };
    }
  } catch {
    // fall through to re-download
  }
  return null;
}

async function downloadToCache({
  kind,
  resourceId,
  messageId,
  conversationId,
  key,
}) {
  const tmpDir = path.join(MEDIA_DIR, `.tmp-${key}-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });
  try {
    const args =
      kind === 'file'
        ? ['drive', 'download', '--node', resourceId, '--output', tmpDir]
        : [
            'chat',
            'message',
            'download-media',
            '--type',
            'mediaId',
            '--resource-id',
            resourceId,
            '--message-id',
            messageId,
            '--open-conversation-id',
            conversationId,
            '--output',
            tmpDir,
          ];
    await dwsRun(args);
    const files = (await readdir(tmpDir)).filter((f) => !f.startsWith('.'));
    if (files.length === 0) throw new Error('dws produced no output file');
    const filename = files[0];
    const cachedName = `${key}${path.extname(filename)}`;
    await rename(path.join(tmpDir, filename), path.join(MEDIA_DIR, cachedName));
    await writeFile(
      path.join(MEDIA_DIR, `${key}.json`),
      JSON.stringify({ file: cachedName, filename }),
    );
    return { filePath: path.join(MEDIA_DIR, cachedName), filename };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Resolve a media asset to `{ filePath, filename, contentType }`, downloading
 * (and caching) through dws when not already present.
 *
 * @throws {Error} `.code = 'bad_args' | 'not_found' | 'download_failed'`
 */
export async function resolveMediaFile({ messageId, resourceId, kind }) {
  if (!messageId || !RESOURCE_RE.test(String(resourceId || ''))) {
    const error = new Error('Invalid parameters');
    error.code = 'bad_args';
    throw error;
  }

  const { rows } = await query(
    `SELECT c.open_conversation_id
       FROM dingtalk_messages m
       JOIN dingtalk_conversations c ON c.id = m.conversation_id
      WHERE m.open_message_id = $1 AND m.content LIKE '%' || $2 || '%'
      LIMIT 1`,
    [messageId, resourceId],
  );
  if (rows.length === 0) {
    const error = new Error('Media not found');
    error.code = 'not_found';
    throw error;
  }

  const key = cacheKey(resourceId);
  await mkdir(MEDIA_DIR, { recursive: true });
  let cached = await findCached(key);
  if (!cached) {
    try {
      cached = await downloadToCache({
        kind,
        resourceId,
        messageId,
        conversationId: rows[0].open_conversation_id,
        key,
      });
    } catch (cause) {
      const error = new Error(cause?.message || 'Failed to fetch media');
      error.code = 'download_failed';
      throw error;
    }
  }

  return {
    filePath: cached.filePath,
    filename: cached.filename,
    contentType: contentTypeForFilename(cached.filePath),
  };
}
