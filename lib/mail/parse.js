/**
 * lib/mail/parse.js — mailparser helpers shared by the mail API routes.
 * (services/mail-bridge/collector.js carries an equivalent inline copy: the
 * container's /app/lib only contains traced modules, so the mounted collector
 * cannot import from here. Keep the two in sync.)
 */

import { simpleParser } from 'mailparser';

export function normalizeMessageId(value) {
  if (!value) return null;
  const raw = Array.isArray(value) ? value[0] : value;
  const id = String(raw).trim().replace(/^<|>$/g, '').toLowerCase();
  return id || null;
}

export function normalizeRefs(value) {
  if (!value) return [];
  const arr = Array.isArray(value) ? value : String(value).split(/\s+/);
  return arr.map((v) => String(v).trim().replace(/^<|>$/g, '').toLowerCase()).filter(Boolean);
}

export function makeSnippet(text, html) {
  const base = (text || '').replace(/\s+/g, ' ').trim();
  if (base) return base.slice(0, 240);
  const stripped = (html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.slice(0, 240) || null;
}

const MAX_BODY_CHARS = 512 * 1024;

export async function parseMessageSource(source) {
  const parsed = await simpleParser(source, { skipImageLinks: true });
  const text = typeof parsed.text === 'string' ? parsed.text.slice(0, MAX_BODY_CHARS) : '';
  const html = typeof parsed.html === 'string' ? parsed.html.slice(0, MAX_BODY_CHARS) : '';
  const attachments = (parsed.attachments || []).map((a) => ({
    filename: a.filename || a.cid || 'attachment',
    contentType: a.contentType || 'application/octet-stream',
    size: a.size ?? a.content?.length ?? 0,
    contentId: a.cid || null,
    inline: Boolean(a.cid && a.contentDisposition === 'inline'),
  }));
  return {
    text,
    html,
    attachments,
    snippet:
      makeSnippet(text, html) ||
      (attachments.length ? `${attachments.length} 个附件（无正文）` : null),
    messageId: normalizeMessageId(parsed.messageId),
    inReplyTo: normalizeMessageId(parsed.inReplyTo),
    references: normalizeRefs(parsed.references),
    subject: parsed.subject || null,
    date: parsed.date ? new Date(parsed.date) : null,
  };
}
