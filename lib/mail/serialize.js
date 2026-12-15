/**
 * lib/mail/serialize.js — DB row → API payload mapping for mail routes.
 */

function normalizeCid(value) {
  return String(value || '').trim().replace(/^<|>$/g, '');
}

export function serializeAddr(list) {
  if (!Array.isArray(list)) return [];
  return list.map((a) => ({ name: a.name || a.email || '', email: a.email || '' }));
}

/**
 * Rewrite `src="cid:..."` references (邮件内联图片) into same-origin
 * attachment URLs so the body renders pictures instead of broken placeholders.
 * The client iframe resolves these relative URLs against the site root.
 */
function inlineCidImages(html, id) {
  if (!html || !html.includes('cid:')) return html;
  return html.replace(
    /(src|xlink:href)=(["'])cid:([^"']+)\2/gi,
    (_m, attr, quote, cid) => `${attr}=${quote}/api/mail/attachments/${id}?cid=${encodeURIComponent(normalizeCid(cid))}${quote}`,
  );
}

export function serializeMessage(row, { full = false } = {}) {
  if (!row) return null;
  const base = {
    id: row.id,
    folder: row.folder,
    uid: row.uid,
    messageId: row.message_id,
    threadKey: row.thread_key,
    subject: row.subject,
    from: { name: row.from_name || '', email: row.from_email || '' },
    to: serializeAddr(row.to_json),
    cc: serializeAddr(row.cc_json),
    date: row.date ? new Date(row.date).toISOString() : null,
    snippet: row.snippet,
    unread: row.unread,
    starred: row.flagged,
    hasAttachments: row.has_attachments,
    attachments: Array.isArray(row.attachments_json) ? row.attachments_json : [],
    sizeBytes: row.size_bytes,
    bodyMissing: row.body_text == null && row.body_html == null,
  };
  if (full) {
    base.bodyText = row.body_text;
    base.bodyHtml = row.body_html ? inlineCidImages(row.body_html, row.id) : row.body_html;
  }
  return base;
}
