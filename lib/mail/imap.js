/**
 * lib/mail/imap.js — ImapFlow connection helpers shared by the collector and
 * the API routes (mark read / star / attachment download).
 *
 * Alimail (qiye.aliyun.com) IMAP specifics:
 *  - login is the full address + password (or 客户端安全密码 if enabled);
 *  - unnamed clients are rejected as "unsafe login" — imapflow sends the
 *    RFC 2971 ID payload automatically once `clientInfo` is provided;
 *  - built-in folder names are localized (已发送 etc.), but imapflow's
 *    list() resolves special-use flags (RFC 6154, with a name-matching
 *    fallback), so we resolve folders by role instead of by literal name.
 */

import { ImapFlow } from 'imapflow';
import { mailConfig, readMailPassword } from './config';

export function imapLogger() {
  return {
    debug: false,
    info: (obj, ...args) => console.info('[imap]', obj?.msg ?? obj, ...args),
    warn: (obj, ...args) => console.warn('[imap]', obj?.msg ?? obj, ...args),
    error: (obj, ...args) => console.error('[imap]', obj?.msg ?? obj, ...args),
  };
}

/** Open + authenticate. Caller owns the returned client (close() it). */
export async function openMailbox() {
  const cfg = mailConfig();
  const password = readMailPassword();
  if (!cfg.account || !password) {
    throw new Error('mail not configured: set MAIL_ACCOUNT and MAIL_PASSWORD_FILE');
  }
  const client = new ImapFlow({
    host: cfg.imapHost,
    port: cfg.imapPort,
    secure: true,
    auth: { user: cfg.account, pass: password },
    logger: imapLogger(),
    clientInfo: { name: 'WorkDash', version: '1.0', vendor: 'workdash' },
  });
  await client.connect();
  return client;
}

/**
 * Map configured targets (['INBOX','sent'] or explicit folder names) onto the
 * folders returned by client.list(). Unknown targets are skipped, not fatal.
 * Alimail reports special-use as LIST flags (e.g. \Sent), not via the
 * SPECIAL-USE response, so check both.
 */
export function resolveSyncFolders(folders, wanted) {
  const targets = wanted && wanted.length ? wanted : ['INBOX', 'sent'];
  const out = [];
  for (const target of targets) {
    const key = String(target).toLowerCase();
    let match = null;
    if (key === 'inbox') {
      match = folders.find((f) => f.path.toUpperCase() === 'INBOX');
    } else if (key === 'sent') {
      const isSent = (f) => {
        const flagList = f.flags instanceof Set ? [...f.flags] : f.flags || [];
        return (f.specialUse?.flag || '').toLowerCase() === '\\sent'
          || flagList.some((x) => String(x).toLowerCase() === '\\sent');
      };
      match = folders.find(isSent) || folders.find((f) => /已发送|sent/i.test(f.path));
    }
    if (!match) {
      match =
        folders.find((f) => f.path === target) ||
        folders.find((f) => f.name === target) ||
        folders.find((f) => f.path.toLowerCase() === key);
    }
    if (match && !out.some((o) => o.path === match.path)) {
      out.push({ path: match.path, role: key === 'sent' ? 'sent' : key === 'inbox' ? 'inbox' : target });
    }
  }
  return out;
}

/**
 * Best-effort mirror of local unread/flagged changes back to the IMAP server.
 * updates: [{ folder, uid, unread, flagged }] — folder must be a canonical
 * mailbox path (as stored by the collector).
 */
export async function syncFlagsToImap(updates) {
  if (!updates.length) return { ok: 0, failed: 0, error: null };
  const client = await openMailbox();
  let ok = 0;
  let failed = 0;
  let firstError = null;
  try {
    for (const u of updates) {
      try {
        const lock = await client.getMailboxLock(u.folder);
        try {
          const uid = Number.parseInt(u.uid, 10);
          if (u.unread === false) await client.messageFlagsAdd({ uid }, ['\\Seen']);
          if (u.unread === true) await client.messageFlagsRemove({ uid }, ['\\Seen']);
          if (u.flagged === true) await client.messageFlagsAdd({ uid }, ['\\Flagged']);
          if (u.flagged === false) await client.messageFlagsRemove({ uid }, ['\\Flagged']);
          ok += 1;
        } finally {
          lock.release();
        }
      } catch (error) {
        failed += 1;
        firstError = firstError || error.message;
      }
    }
  } finally {
    await client.logout().catch(() => {});
    try {
      if (typeof client.close === 'function') client.close();
    } catch {
      /* already closed */
    }
  }
  return { ok, failed, error: firstError };
}
