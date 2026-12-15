/**
 * lib/fetch/sources/media.js — pull image attachments into the vault next to the
 * note that references them.
 *
 * A note whose line says `[图片消息](mediaId=@lQLP…)` is useless in the brain: the
 * media id is an opaque handle into DingTalk, the signed URL dws returns expires
 * within hours, and nothing downstream can render either. So a capture downloads
 * what it can and rewrites the line to a vault-relative link
 * (`media/img-<hash>.jpg`), which the Files panel renders, Obsidian renders, and
 * the indexer keeps as ordinary text.
 *
 * Two sources of bytes, in order of preference:
 *   1. the signed URL already in `message.resources[]` — one HTTP GET;
 *   2. `dws chat message download-media` for messages that only carry a mediaId.
 *
 * Everything here is best-effort by design: a failed image leaves the original
 * token in place and the rest of the capture still succeeds, because 自动抓取 runs
 * this unattended and one expired link must not eat the hour's notes.
 */

import { createHash } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveVaultPath } from '@/lib/vault';
import { assertAllowedUrl } from '../url-guard.js';
import { runDws } from './dws.js';

/** Extensions we are willing to put in the vault as an image. */
const IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.jfif',
  '.png',
  '.gif',
  '.webp',
  '.bmp',
  '.avif',
  '.heic',
]);

/** Media ids look like `@lQLPKHv58…` or `$iwEdAqNqcGc…`; both are opaque handles. */
const MEDIA_TOKEN = /\[[^\]]{0,12}\]\(mediaId=([@$][A-Za-z0-9_=+/ -]{6,})\)/g;

/** Magic numbers, because the dws path reports no content type. */
const SIGNATURES = [
  ['\xff\xd8\xff', '.jpg'],
  ['\x89PNG\r\n\x1a\n', '.png'],
  ['GIF8', '.gif'],
  ['BM', '.bmp'],
];

/** @returns {string[]} the mediaIds embedded in a message's text, in order. */
export function mediaIdsIn(content) {
  const ids = [];
  const text = String(content || '');
  MEDIA_TOKEN.lastIndex = 0;
  let match;
  while ((match = MEDIA_TOKEN.exec(text)) !== null) ids.push(match[1]);
  return ids;
}

/**
 * Image attachments dws already described. Filtered to images on purpose: video
 * and voice would eat the whole byte budget, and "把图片加进来" is what was asked
 * for. Anything else simply keeps its original token in the note.
 */
export function imageResources(message) {
  const list = Array.isArray(message?.resources) ? message.resources : [];
  return list
    .map((resource) => ({
      resourceId: String(resource?.resourceId || ''),
      resourceIdType: String(resource?.resourceIdType || ''),
      resourceType: String(resource?.resourceType || '').toLowerCase(),
      url: String(resource?.url || ''),
    }))
    .filter(
      (resource) =>
        resource.resourceId &&
        (resource.resourceType === 'image' ||
          (resource.resourceType !== 'video' &&
            resource.resourceType !== 'audio' &&
            extensionFromUrl(resource.url))),
    );
}

/** Extension from a URL's path, ignoring the signed query string. */
export function extensionFromUrl(rawUrl) {
  try {
    const name = path.posix.basename(new URL(rawUrl).pathname).toLowerCase();
    const dot = name.lastIndexOf('.');
    if (dot < 0) return '';
    const ext = name.slice(dot);
    return IMAGE_EXTENSIONS.has(ext) ? (ext === '.jpeg' ? '.jpg' : ext) : '';
  } catch {
    return '';
  }
}

/** Replace each mediaId token with the image link we managed to store. */
export function replaceMediaTokens(text, links) {
  let index = 0;
  return String(text || '').replace(MEDIA_TOKEN, (match) => {
    const link = links[index++];
    return link || match;
  });
}

/** Content type → extension, used when the URL carries no usable name. */
export function extensionForType(contentType) {
  const subtype = String(contentType || '')
    .split(';')[0]
    .trim();
  if (subtype === 'image/jpeg' || subtype === 'image/jpg') return '.jpg';
  const ext = subtype.startsWith('image/') ? `.${subtype.slice(6)}` : '';
  return IMAGE_EXTENSIONS.has(ext) ? ext : '';
}

function sniffExtension(buffer) {
  for (const [signature, ext] of SIGNATURES) {
    if (buffer.subarray(0, signature.length).toString('latin1') === signature) {
      return ext;
    }
  }
  if (
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return '.webp';
  }
  return '';
}

/** Stable, collision-free, re-runnable: the resource id hashed into a name. */
export function mediaHash(resourceId) {
  return createHash('sha256')
    .update(String(resourceId))
    .digest('hex')
    .slice(0, 16);
}

export function mediaFileName(resourceId, extension = '') {
  return `img-${mediaHash(resourceId)}${extension}`;
}

/**
 * One message reads differently before and after its image is stored
 * (`[图片消息](mediaId=@x)` versus `![图片](media/img-<hash(x)>.jpg)`), and a capture
 * that re-reads the same window would key those two spellings apart and print the
 * line twice. Keying on the normalised text instead keeps one entry per message:
 * the stored file name is derived from the media id, so both forms collapse onto
 * the same hash.
 */
export function normalizeMediaText(content) {
  return String(content || '')
    .replace(MEDIA_TOKEN, (_match, id) => `图片<${mediaHash(id)}>`)
    .replace(
      /!\[图片\]\([^)]*img-([0-9a-f]{16})[^)]*\)/g,
      (_match, hash) => `图片<${hash}>`,
    );
}

async function sizeOf(relativePath) {
  try {
    const info = await stat(resolveVaultPath(relativePath));
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

async function storeFromBytes(bytes, relativePath) {
  const absolute = resolveVaultPath(relativePath);
  await mkdir(path.dirname(absolute), { recursive: true });
  // Temp file then rename: a half-written download must never look complete to
  // the next capture's dedupe check.
  const temp = `${absolute}.part-${process.pid}`;
  await writeFile(temp, bytes);
  await rename(temp, absolute);
  return bytes.length;
}

/** The hashed name only differs by extension, so look for any variant. */
async function findStored(folder, resourceId) {
  const stem = mediaFileName(resourceId);
  try {
    // Resolved: a vault-relative folder is not relative to the process's
    // working directory, and checking the wrong path makes every capture
    // re-download what it already has.
    for (const name of await readdir(resolveVaultPath(folder))) {
      if (name.startsWith(stem)) {
        const relPath = `${folder}/${name}`;
        const bytes = await sizeOf(relPath);
        if (bytes) return { relPath, bytes };
      }
    }
  } catch {
    // folder does not exist yet
  }
  return null;
}

async function httpGetCapped(url, maxBytes, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        // Distinguish "bigger than the budget" from "the server said no": the note
        // has to tell the reader whether raising the cap would get them the file.
        return { tooLarge: true, bytes: Buffer.alloc(0) };
      }
      chunks.push(Buffer.from(value));
    }
    return {
      bytes: Buffer.concat(chunks),
      contentType: res.headers.get('content-type') || '',
      finalUrl: res.url || url,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A readable, stable file name for a stored attachment: `<id>-<name>`, with
 * everything that would break a Markdown link or a filesystem path replaced by a
 * single dash. The id leads so a renamed upload still dedupes, and spaces are
 * flattened because `media/任务 单.pdf` would not render as a link.
 */
export function storedFileName(fileId, originalName, extension = '') {
  let cleaned = String(originalName || '')
    .replace(/[\\/:*?"<>|()[\]#%{}\s]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  // The extension is decided separately (a URL or a content type can disagree
  // with the name), so a name that already ends in it must not grow a second copy.
  if (extension && cleaned.toLowerCase().endsWith(extension)) {
    cleaned = cleaned.slice(0, -extension.length).replace(/[-.]+$/g, '');
  }
  const stem = String(fileId ?? '')
    .replace(/[^0-9A-Za-z_-]/g, '')
    .slice(0, 24);
  const base = [stem, cleaned].filter(Boolean).join('-');
  return `${base || mediaFileName(cleaned || 'file')}${extension}`;
}

/**
 * What we refuse to put in the vault: streaming media and executables. Everything
 * else is stored — including a `.py` a student submitted or a `.pages` document,
 * because an allowlist of "documents" once skipped the files that *were* the
 * homework. Size is the real limit, and the capture's byte caps enforce it.
 */
const UNSTORABLE_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.m4v',
  '.webm',
  '.mp3',
  '.wav',
  '.m4a',
  '.amr',
  '.aac',
  '.flac',
  '.exe',
  '.msi',
  '.dmg',
  '.apk',
  '.iso',
]);

export function isStorableFileType(extension) {
  if (!extension) return true; // unknown: try it, the byte cap is the guard
  return !UNSTORABLE_EXTENSIONS.has(extension);
}

/**
 * Download one named file (an assignment attachment, a submitted work file) into
 * `<dir>/media/`. Unlike 钉钉's images these keep their human-readable names,
 * because "任务单.pdf" is the information the note is supposed to carry.
 *
 * `into` overrides that default folder outright, which is what the 课件 source
 * needs: courseware belongs in `yungu/<课程>/课件/`, not in a `media/` subfolder
 * shared with assignment attachments.
 * @returns {Promise<{relPath: string, bytes: number, fresh: boolean}>}
 */
export async function downloadFile({
  dir,
  into,
  fileId,
  name,
  url,
  maxBytes,
  timeoutMs,
  replace = false,
}) {
  const folder = into
    ? String(into).replace(/\/+$/, '')
    : `${String(dir).replace(/\/+$/, '')}/media`;
  const guessed =
    extensionFromUrl(url) ||
    (name && path.extname(String(name)).toLowerCase()) ||
    '';
  const relPath = `${folder}/${storedFileName(fileId, name, guessed)}`;

  // `replace` 用于「同名文件内容已知有误」的修复路径（v1.0 曾把云谷预览的 PDF
  // 存成 .pptx）：不再把已存在的文件当成下载完成，直接重新取字节覆盖。
  const present = replace ? 0 : await sizeOf(relPath);
  if (present) return { relPath, bytes: present, fresh: false };

  const fetched = await httpGetCapped(url, maxBytes, timeoutMs);
  if (!fetched) throw new Error('下载失败');
  if (fetched.tooLarge) {
    throw new Error(`超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`);
  }
  if (!fetched.bytes.length) {
    // 云谷会给「上传没传完」的文件留一条记录并照常发签名地址，取回来是 0 字节。
    // 存一个 0 字节文件等于把「打不开」写进 vault，不如在笔记里说清楚。
    throw new Error('云谷返回 0 字节（上传未完成）');
  }
  const extension =
    guessed ||
    fetched.extension ||
    extensionForType(fetched.contentType) ||
    '.bin';
  const finalPath = `${folder}/${storedFileName(fileId, name, extension)}`;
  const bytes = await storeFromBytes(fetched.bytes, finalPath);
  return { relPath: finalPath, bytes, fresh: true };
}

/**
 * Download one attachment into `<dir>/media/`.
 * @returns {Promise<{relPath: string, bytes: number, fresh: boolean}>}
 * @throws {Error} with a Chinese message when nothing could be stored
 */
export async function downloadImage({
  dir,
  resourceId,
  resourceIdType,
  url,
  mediaId,
  messageId,
  conversationId,
  maxBytes,
  timeoutMs,
}) {
  const folder = `${String(dir).replace(/\/+$/, '')}/media`;
  const handle = resourceId || mediaId;
  if (!handle) throw new Error('消息里没有资源 ID');

  const already = await findStored(folder, handle);
  if (already) return { ...already, fresh: false };

  if (url && urlAllowed(url)) {
    const fetched = await httpGetCapped(url, maxBytes, timeoutMs);
    if (!fetched) throw new Error('图片下载失败');
    if (fetched.tooLarge)
      throw new Error(`图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`);
    const extension =
      extensionFromUrl(fetched.finalUrl) ||
      extensionForType(fetched.contentType) ||
      '.jpg';
    const relPath = `${folder}/${mediaFileName(handle, extension)}`;
    const bytes = await storeFromBytes(fetched.bytes, relPath);
    return { relPath, bytes, fresh: true };
  }

  // No usable URL: the CLI mints a fresh signed one itself. That verb only
  // understands mediaId handles (a drive fileId needs `dws drive download`).
  if (resourceIdType && resourceIdType !== 'mediaId') {
    throw new Error('这种资源只能用钉盘下载，未接入');
  }
  if (!messageId || !conversationId) {
    throw new Error('消息缺少 message-id 或 conversation-id');
  }

  const temp = path.join(
    os.tmpdir(),
    `dws-media-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    await runDws(
      [
        'chat',
        'message',
        'download-media',
        '--type',
        'mediaId',
        '--resource-id',
        handle,
        '--message-id',
        messageId,
        '--open-conversation-id',
        conversationId,
        '--output',
        temp,
      ],
      { timeoutMs },
    );
    const bytes = await readFile(temp);
    if (!bytes.length) throw new Error('dws 没有返回文件内容');
    if (bytes.length > maxBytes) throw new Error('图片超过大小上限');
    const relPath = `${folder}/${mediaFileName(
      handle,
      sniffExtension(bytes) || '.jpg',
    )}`;
    const stored = await storeFromBytes(bytes, relPath);
    return { relPath, bytes: stored, fresh: true };
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

/**
 * The URL comes out of a remote payload, so it is checked the same way a scraped
 * page is: "dws said so" is not a reason to fetch 169.254.169.254.
 */
function urlAllowed(rawUrl) {
  try {
    assertAllowedUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}
