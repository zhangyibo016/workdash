/**
 * services/dingtalk-digest/enrich.js — attachment enrichment ("窗口富化").
 *
 * Teachers post HTML/Office/PDF files; without this step the digest sees only
 * a filename or a dead alidocs.com link. Here every attachment in a window is
 * downloaded (cached by id), its text extracted, and the text is inlined into
 * the LLM window context — so homework requirements become scoreable content.
 *
 * Sources:
 *   `[文件] <name> fileId: <id>`   → dws drive download (node=<id>), best
 *                                    effort resolve via drive find-file
 *   `mediaId=...` (image/audio)    → dws chat message download-media (context
 *                                    needs message id + conversation id)
 *   alidocs.dingtalk.com card      → recorded as a document pointer; body
 *                                    extraction is best-effort (see TODO)
 *
 * Failures never block a window: the item is marked attachment:'partial' and
 * the window state machine can retry downloads alone.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

const DWS_PATH = process.env.DWS_PATH || 'dws';
export const FILES_DIR = process.env.DIGEST_FILES_DIR || '/data/dingtalk-media/digest-files';
const CONVERTER_URL = (process.env.LIBREOFFICE_CONVERTER_URL || 'http://libreoffice-converter:8083').replace(/\/+$/, '');
const MAX_INLINE_CHARS = Math.max(500, parseInt(process.env.DIGEST_MAX_ATTACHMENT_CHARS || '12000', 10));
const MAX_FILE_BYTES = Math.max(50_000, parseInt(process.env.DIGEST_MAX_ATTACHMENT_BYTES || '30_000_000', 10));

// Matches what lib/dingtalk/mediaContent.js already parses in Postgres content.
const FILE_RE = /\[文件\]\s*([^\n]*?)\s*fileId:\s*([\w+/=.-]+)/g;
const MEDIA_RE = /\[([^\]\n]{1,40}?)\]\(mediaId=(@[\w+/=.-]+)\)/g;
const ALIDOCS_RE = /https:\/\/alidocs\.dingtalk\.com\/[^\s)\]]+/g;

const TEXT_EXT = new Set(['md', 'txt', 'csv', 'html', 'htm', 'json', 'xml', 'log', 'srt', 'vtt']);
const OFFICE_EXT = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'rtf']);
// 安装包/镜像类：内容永远是二进制，正文提取无意义，且可能上 GB——直接跳过
// （2026-12-14 哦鲸鲸群的 2.3GB .dmg 曾把 640m 容器打进 OOM）。
const SKIP_EXT = new Set(['dmg', 'exe', 'msi', 'iso', 'pkg', 'app', 'deb', 'rpm', 'apk', 'ipa', 'appimage', 'dmg.gz', 'tar', 'gz', 'bz2', 'xz', '7z', 'rar', 'zip']);

function dwsRun(args, timeout = 120_000) {
  return new Promise((resolve) => {
    execFile(
      DWS_PATH,
      args,
      { timeout, maxBuffer: 50 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, error: String(stderr || error.message).trim().slice(0, 300) });
          return;
        }
        resolve({ ok: true, stdout });
      },
    );
  });
}

function cachePath(kind, id, filename) {
  const hash = createHash('sha1').update(`${kind}:${id}`).digest('hex').slice(0, 16);
  const ext = path.extname(String(filename || '')).slice(0, 12);
  return path.join(FILES_DIR, `${hash}${ext}`);
}

/** Pre-download size/extension guard: installers never download; oversized
 * files are recorded as pointers. `dws drive +info --node <id>` → {size,…}. */
async function shouldSkip(fileId, filename) {
  const ext = path.extname(String(filename || '')).slice(1).toLowerCase();
  if (ext && SKIP_EXT.has(ext)) {
    return { skip: true, reason: `安装包/压缩类（.${ext}）不提取正文` };
  }
  const info = await dwsRun(['drive', '+info', '--node', String(fileId)], 30_000);
  if (info.ok) {
    const m = String(info.stdout).match(/"size"\s*:\s*(\d+)/) || String(info.stdout).match(/(\d{4,})\s*bytes/i);
    const size = m ? parseInt(m[1], 10) : null;
    if (size !== null && size > MAX_FILE_BYTES) {
      return { skip: true, reason: `文件过大（${(size / 1e6).toFixed(1)}MB > 上限）` };
    }
  }
  return { skip: false };
}

/** dws drive download --node <id>; falls back to find-file by name. */
async function downloadFileById(fileId, filename, messageId, conversationId) {
  const cached = cachePath('file', fileId, filename);
  if (existsSync(cached) && statSync(cached).size > 0) return { ok: true, path: cached, cached: true };
  mkdirSync(FILES_DIR, { recursive: true });

  const out = `${cachePath('file', fileId, filename)}.dl`;
  let res = await dwsRun(['drive', 'download', '--node', String(fileId), '--output', out], 300_000);
  if (!res.ok || !existsSync(out)) {
    // Resolve the dingtalk-drive dentry by filename, then retry.
    if (filename) {
      const found = await dwsRun(['drive', '+find-file', '--keyword', String(filename).slice(0, 60)]);
      const match = String(found.stdout || '').match(/[\w+/=-]{10,}/g) || [];
      for (const candidate of match.slice(0, 3)) {
        res = await dwsRun(['drive', 'download', '--node', candidate, '--output', out], 300_000);
        if (res.ok && existsSync(out)) break;
      }
    }
  }
  if (!res.ok || !existsSync(out)) {
    return { ok: false, error: res.error || 'drive download produced no file' };
  }
  const final = existsSync(`${out}.txt`) ? `${out}.txt` : out;
  try {
    writeFileSync(cached, readFileSync(final));
  } catch (e) {
    return { ok: false, error: `cache write failed: ${e.message}` };
  }
  rmSync(final, { force: true });
  return { ok: true, path: cached, cached: false };
}

/** LibreOffice converter (also handles pdf) → { text }. */
async function extractViaConverter(filePath, filename) {
  const res = await fetch(`${CONVERTER_URL}/convert-upload`, {
    method: 'POST',
    headers: { 'x-filename': encodeURIComponent(path.basename(filename || filePath)) },
    body: readFileSync(filePath),
    signal: AbortSignal.timeout(180_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    return { ok: false, error: body.error || `converter HTTP ${res.status}` };
  }
  return { ok: true, text: String(body.text || '') };
}

/** Naive HTML → readable text (no DOM dependency in the service container). */
function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extract text from a downloaded file by extension.
 * @returns {Promise<{ok: boolean, text?: string, error?: string, truncated?: boolean}>}
 */
async function extractText(filePath, filename) {
  const ext = path.extname(String(filename || filePath)).slice(1).toLowerCase();
  let result;
  if (TEXT_EXT.has(ext)) {
    const buf = readFileSync(filePath);
    const text = buf.toString('utf8');
    result = { ok: true, text: ext.startsWith('htm') ? htmlToText(text) : text };
  } else if (OFFICE_EXT.has(ext)) {
    result = await extractViaConverter(filePath, filename);
  } else if (ext === 'zip' || ext === 'rar' || ext === '7z') {
    result = { ok: true, text: `(压缩包 ${filename}，未解包：内容以文件清单为准)` };
  } else {
    result = { ok: false, error: `no extractor for .${ext}` };
  }
  if (result.ok && result.text && result.text.length > MAX_INLINE_CHARS) {
    result.text = `${result.text.slice(0, MAX_INLINE_CHARS)}\n…[截断，原文见缓存 ${filePath}]`;
    result.truncated = true;
  }
  return result;
}

/**
 * Enrich a window: find attachments in the raw messages, download + extract,
 * return `{ attachments: [...], extraContext: string }`.
 *
 * @param {Array<object>} messages - windowMessages() rows
 * @param {{openConversationId: string}} conv
 */
export async function enrichWindow(messages, conv) {
  mkdirSync(FILES_DIR, { recursive: true });
  const attachments = [];
  const seen = new Set();

  for (const m of messages) {
    const content = String(m.content || '');
    let match;

    FILE_RE.lastIndex = 0;
    while ((match = FILE_RE.exec(content)) !== null) {
      const filename = match[1].trim();
      const fileId = match[2];
      const key = `file:${fileId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const att = {
        kind: 'file',
        fileId,
        name: filename || 'file',
        messageId: m.open_message_id,
        sender: m.sender_name,
      };
      const skip = await shouldSkip(fileId, filename);
      if (skip.skip) {
        attachments.push({ ...att, attachment: 'pointer', note: skip.reason });
        continue;
      }
      const dl = await downloadFileById(fileId, filename, m.open_message_id, conv.openConversationId);
      if (!dl.ok) {
        attachments.push({ ...att, attachment: 'partial', error: dl.error });
        continue;
      }
      const ex = await extractText(dl.path, filename);
      if (!ex.ok) {
        attachments.push({ ...att, attachment: 'partial', path: dl.path, error: ex.error });
        continue;
      }
      attachments.push({ ...att, attachment: 'ok', path: dl.path, chars: ex.text.length });
      att._text = ex.text;
    }

    // Media (image/audio/video) is context for humans, not text for the LLM:
    // record it as evidence, skip content extraction (vision OCR stays an
    // open question in the plan).
    MEDIA_RE.lastIndex = 0;
    while ((match = MEDIA_RE.exec(content)) !== null) {
      const mediaId = match[2];
      const key = `media:${mediaId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      attachments.push({
        kind: 'media',
        mediaId,
        messageId: m.open_message_id,
        sender: m.sender_name,
        attachment: 'pointer',
      });
    }
  }

  // alidocs document cards (teacher-shared online docs): record pointers.
  const docLinks = new Set();
  for (const m of messages) {
    ALIDOCS_RE.lastIndex = 0;
    const c = String(m.content || '');
    let match;
    while ((match = ALIDOCS_RE.exec(c)) !== null) docLinks.add(match[0]);
  }
  for (const url of docLinks) {
    attachments.push({ kind: 'alidocs', url, attachment: 'pointer' });
  }

  // Inline extracted texts as fenced context blocks for the LLM.
  const parts = [];
  for (const att of attachments) {
    if (att._text) {
      parts.push(`<attachment name="${att.name}" fileId="${att.fileId}" sender="${att.sender}">\n${att._text}\n</attachment>`);
      delete att._text;
    } else if (att.attachment === 'partial') {
      parts.push(`<attachment name="${att.name}" status="partial">${att.error || 'download/extract failed'}</attachment>`);
    }
  }
  return { attachments, extraContext: parts.join('\n\n') };
}
