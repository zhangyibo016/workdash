/**
 * lib/mail/lazy.js — on-demand IMAP body fetch.
 *
 * The collector only parses bodies for the newest messages per cycle; rows
 * older than that (or header-only) are completed when the UI first opens
 * them. Failures are non-fatal: the caller returns whatever the mirror has.
 */

import { openMailbox } from './imap.js';
import { parseMessageSource } from './parse.js';
import { query } from './db.js';

/**
 * row: mail_messages row. Returns the row with body fields filled in when the
 * mirror lacked them (persisted back to the DB).
 */
export async function ensureBody(row) {
  if (!row || (row.body_text != null && row.body_html != null)) return row;
  try {
    const client = await openMailbox();
    try {
      const lock = await client.getMailboxLock(row.folder);
      try {
        let message = null;
        for await (const msg of client.fetch({ uid: Number.parseInt(row.uid, 10) }, { uid: true, source: true }, { uid: true })) {
          message = msg;
        }
        if (!message?.source) return row;
        const parsed = await parseMessageSource(message.source);
        await query(
          `UPDATE mail_messages
              SET body_text = $2, body_html = $3, snippet = COALESCE(snippet, $4),
                  attachments_json = CASE WHEN attachments_json::text = '[]' THEN $5::jsonb ELSE attachments_json END,
                  has_attachments = has_attachments OR $6,
                  message_id = COALESCE(message_id, $7),
                  updated_at = now()
            WHERE id = $1`,
          [
            row.id,
            parsed.text || null,
            parsed.html || null,
            parsed.snippet,
            JSON.stringify(parsed.attachments),
            parsed.attachments.length > 0,
            parsed.messageId,
          ],
        );
        return {
          ...row,
          body_text: parsed.text || null,
          body_html: parsed.html || null,
          snippet: row.snippet ?? parsed.snippet,
          attachments_json: Array.isArray(row.attachments_json) && row.attachments_json.length
            ? row.attachments_json
            : parsed.attachments,
          has_attachments: row.has_attachments || parsed.attachments.length > 0,
        };
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => {});
      try {
        if (typeof client.close === 'function') client.close();
      } catch {
        /* already closed */
      }
    }
  } catch (error) {
    console.warn(`[mail] lazy body fetch failed for ${row.folder}#${row.uid}: ${error.message}`);
    return row;
  }
}

/** Fetch the raw RFC822 source of one message (for attachment downloads). */
export async function fetchMessageSource(folder, uid) {
  const client = await openMailbox();
  try {
    const lock = await client.getMailboxLock(folder);
    try {
      let message = null;
      for await (const msg of client.fetch({ uid: Number.parseInt(uid, 10) }, { uid: true, source: true }, { uid: true })) {
        message = msg;
      }
      return message?.source ?? null;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
    try {
      if (typeof client.close === 'function') client.close();
    } catch {
      /* already closed */
    }
  }
}
