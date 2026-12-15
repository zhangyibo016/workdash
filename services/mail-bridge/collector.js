#!/usr/bin/env node
/**
 * Yungu mailbox (Alimail) IMAP collector.
 *
 * Polls the configured folders over IMAP and mirrors messages into the
 * mail_messages table (see prisma/migrations/0006_mail_tables). Idempotent
 * upserts keyed by (mailbox, folder, uid); nothing is ever deleted here —
 * local rows survive mailbox-side cleanup as history.
 *
 * Depth policy:
 *  - incremental polls fetch every message newer than the stored UID cursor;
 *  - the initial sync stores headers for the whole mailbox but only parses
 *    bodies for the newest BODIES_PER_POLL (per cycle until caught up);
 *  - anything older is completed on demand by GET /api/mail/messages/[id],
 *    which lazily fetches + caches the source over IMAP.
 *
 * Flags written in WorkDash are pushed back to IMAP by the API route, so this
 * collector only ever *reads* the mailbox (plus periodic flag refresh, so
 * reads done in webmail show up here within FLAG_REFRESH_EVERY_POLLS cycles).
 */

import { createRequire } from 'module';
import fs from 'node:fs';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');

// NOTE: intentionally self-contained (same as services/yungu-bridge): the
// container's /app/lib only holds Next.js-traced modules, so this collector
// must NOT import from lib/mail/*. The app-side twin lives in
// lib/mail/imap.js — keep the two in sync when touching connection options.
function trim(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function readMailPassword() {
  const file = trim(process.env.MAIL_PASSWORD_FILE);
  if (file) {
    try {
      return trim(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      console.error(`[mail-collector] MAIL_PASSWORD_FILE unreadable (${file}): ${error.message}`);
      return '';
    }
  }
  return trim(process.env.MAIL_PASSWORD);
}

function mailConfig() {
  return {
    account: trim(process.env.MAIL_ACCOUNT),
    imapHost: trim(process.env.MAIL_IMAP_HOST) || 'imap.qiye.aliyun.com',
    imapPort: Number.parseInt(process.env.MAIL_IMAP_PORT || '993', 10),
    folders: trim(process.env.MAIL_FOLDERS)
      ? trim(process.env.MAIL_FOLDERS)
          .split(',')
          .map((f) => f.trim())
          .filter(Boolean)
      : null,
  };
}

function imapLogger() {
  return {
    debug: false,
    info: (obj, ...args) => console.info('[imap]', obj?.msg ?? obj, ...args),
    warn: (obj, ...args) => console.warn('[imap]', obj?.msg ?? obj, ...args),
    error: (obj, ...args) => console.error('[imap]', obj?.msg ?? obj, ...args),
  };
}

async function openMailbox(cfg, password) {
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

function resolveSyncFolders(folders, wanted) {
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
    if (match && !out.some((o) => o.path === match.path)) out.push({ path: match.path, role: key });
  }
  return out;
}


const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('[mail-collector] DATABASE_URL is required');
  process.exit(1);
}

const POLL_INTERVAL_MS = Math.max(10000, parseInt(process.env.MAIL_POLL_INTERVAL_MS || '60000', 10));
// Adaptive backoff: a quiet inbox does not need an IMAP connect + full folder
// LIST every minute. Empty cycles stretch the wait up to MAIL_IDLE_INTERVAL_MS;
// a cycle that found new headers snaps back to MAIL_POLL_INTERVAL_MS and keeps
// it fast for MAIL_ACTIVE_WINDOW_MS. Caps the connection churn on the mailbox.
const POLL_IDLE_INTERVAL_MS = Math.max(
  POLL_INTERVAL_MS,
  parseInt(process.env.MAIL_IDLE_INTERVAL_MS || '180000', 10),
);
const POLL_ACTIVE_WINDOW_MS = Math.max(
  POLL_INTERVAL_MS,
  parseInt(process.env.MAIL_ACTIVE_WINDOW_MS || '300000', 10),
);
// How many message bodies to download+parse per poll cycle (initial catch-up
// is paced across cycles so a big inbox never hammers the mailbox).
const BODIES_PER_POLL = Math.max(10, parseInt(process.env.MAIL_BODIES_PER_POLL || '150', 10));
// Cap on stored body text length (chars) — oversized HTML gets truncated with
// a marker; full fidelity stays available via on-demand IMAP fetch.
const MAX_BODY_CHARS = 512 * 1024;
// Every N polls, re-read flags on the newest FRESH_UIDS messages so reads
// performed in the webmail client propagate to the mirror.
const FLAG_REFRESH_EVERY_POLLS = Math.max(1, parseInt(process.env.MAIL_FLAG_REFRESH_EVERY_POLLS || '10', 10));
const FRESH_UIDS = 500;

const pool = new Pool({ connectionString: DATABASE_URL });

function log(...args) {
  console.log(`[${new Date().toISOString()}] [mail-collector]`, ...args);
}

function normalizeMessageId(value) {
  if (!value) return null;
  const raw = Array.isArray(value) ? value[0] : value;
  const id = String(raw).trim().replace(/^<|>$/g, '').toLowerCase();
  return id || null;
}

function normalizeRefs(value) {
  if (!value) return [];
  const arr = Array.isArray(value) ? value : String(value).split(/\s+/);
  return arr.map((v) => String(v).trim().replace(/^<|>$/g, '').toLowerCase()).filter(Boolean);
}

function addrList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((a) => a && (a.address || a.name))
    .map((a) => ({ name: a.name || null, email: a.address || null }));
}

// Gmail-style thread key: first Message-ID in the References chain, else the
// In-Reply-To, else a subject-based bucket. Stable across folders.
function threadKey(envelope, parsed) {
  const refs = normalizeRefs(envelope.references ?? parsed?.references);
  if (refs.length) return refs[0];
  const replyTo = normalizeMessageId(envelope.inReplyTo ?? parsed?.inReplyTo);
  if (replyTo) return replyTo;
  const subject = String(envelope.subject ?? parsed?.subject ?? '')
    .replace(/^(re|fw|fwd)\s*(\[\d+\])?:\s*/gi, '')
    .trim()
    .toLowerCase();
  const from = normalizeMessageId(envelope.messageId ?? parsed?.messageId) || '';
  return subject ? `subj:${subject}|${from}` : `msg:${from}`;
}

function makeSnippet(text, html) {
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

async function getSyncState(mailbox, folder) {
  const { rows } = await pool.query(
    'SELECT uid_validity, last_uid, initial_sync_done FROM mail_sync_state WHERE mailbox = $1 AND folder = $2',
    [mailbox, folder],
  );
  return rows[0] || { uid_validity: 0, last_uid: 0, initial_sync_done: false };
}

async function setSyncState(mailbox, folder, patch) {
  await pool.query(
    `INSERT INTO mail_sync_state (mailbox, folder, uid_validity, last_uid, initial_sync_done, last_sync_at, last_error)
     VALUES ($1, $2, $3, $4, $5, now(), $6)
     ON CONFLICT (mailbox, folder) DO UPDATE SET
       uid_validity = EXCLUDED.uid_validity,
       last_uid = EXCLUDED.last_uid,
       initial_sync_done = EXCLUDED.initial_sync_done,
       last_sync_at = now(),
       last_error = EXCLUDED.last_error`,
    [
      mailbox,
      folder,
      String(patch.uidValidity),
      String(patch.lastUid),
      patch.initialSyncDone,
      patch.error ?? null,
    ],
  );
}

async function upsertMessage(m) {
  await pool.query(
    `INSERT INTO mail_messages
       (mailbox, folder, uid, message_id, thread_key, in_reply_to, references_json,
        from_email, from_name, to_json, cc_json, subject, snippet, date, size_bytes,
        has_attachments, attachments_json, body_text, body_html, unread, flagged)
     VALUES
       ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
     ON CONFLICT (mailbox, folder, uid) DO UPDATE SET
       unread = EXCLUDED.unread,
       flagged = EXCLUDED.flagged,
       message_id = COALESCE(mail_messages.message_id, EXCLUDED.message_id),
       thread_key = COALESCE(mail_messages.thread_key, EXCLUDED.thread_key),
       subject = COALESCE(mail_messages.subject, EXCLUDED.subject),
       date = COALESCE(mail_messages.date, EXCLUDED.date),
       snippet = COALESCE(mail_messages.snippet, EXCLUDED.snippet),
       size_bytes = COALESCE(mail_messages.size_bytes, EXCLUDED.size_bytes),
       from_email = COALESCE(mail_messages.from_email, EXCLUDED.from_email),
       from_name = COALESCE(mail_messages.from_name, EXCLUDED.from_name),
       to_json = CASE WHEN mail_messages.to_json::text = '[]' THEN EXCLUDED.to_json ELSE mail_messages.to_json END,
       cc_json = CASE WHEN mail_messages.cc_json::text = '[]' THEN EXCLUDED.cc_json ELSE mail_messages.cc_json END,
       references_json = CASE WHEN mail_messages.references_json::text = '[]' THEN EXCLUDED.references_json ELSE mail_messages.references_json END,
       body_text = COALESCE(mail_messages.body_text, EXCLUDED.body_text),
       body_html = COALESCE(mail_messages.body_html, EXCLUDED.body_html),
       has_attachments = (mail_messages.has_attachments OR EXCLUDED.has_attachments),
       attachments_json = CASE
         WHEN mail_messages.attachments_json::text = '[]' THEN EXCLUDED.attachments_json
         ELSE mail_messages.attachments_json END,
       updated_at = now()`,
    [
      m.mailbox,
      m.folder,
      m.uid,
      m.messageId,
      m.threadKey,
      m.inReplyTo,
      JSON.stringify(m.references),
      m.fromEmail,
      m.fromName,
      JSON.stringify(m.to),
      JSON.stringify(m.cc),
      m.subject,
      m.snippet,
      m.date,
      m.sizeBytes,
      m.hasAttachments,
      JSON.stringify(m.attachments),
      m.bodyText,
      m.bodyHtml,
      m.unread,
      m.flagged,
    ],
  );
}

// imapflow returns flags as a Set; normalize for the boolean columns.
function hasFlag(flags, name) {
  if (!flags) return false;
  if (flags instanceof Set) return flags.has(name);
  return Array.isArray(flags) && flags.includes(name);
}

// Header row → DB fields (body fields absent until the source is parsed).
function headerRow(folder, mailbox, msg) {
  const env = msg.envelope || {};
  return {
    mailbox,
    folder,
    uid: String(msg.uid),
    messageId: normalizeMessageId(env.messageId),
    threadKey: threadKey(env, null),
    inReplyTo: normalizeMessageId(env.inReplyTo),
    references: normalizeRefs(env.references),
    fromEmail: env.from?.[0]?.address || null,
    fromName: env.from?.[0]?.name || null,
    to: addrList(env.to),
    cc: addrList(env.cc),
    subject: env.subject ?? null,
    date: env.date ? new Date(env.date) : null,
    sizeBytes: msg.size ?? null,
    unread: !hasFlag(msg.flags, '\\Seen'),
    flagged: hasFlag(msg.flags, '\\Flagged'),
    snippet: null,
    hasAttachments: false,
    attachments: [],
    bodyText: null,
    bodyHtml: null,
  };
}

async function applyParsed(m, source) {
  const parsed = await simpleParser(source, { skipImageLinks: true });
  // mailparser only exposes text/html as strings when the message actually
  // has those parts; printer/scanner mails carry attachments alone. A parsed
  // message without body stores empty strings so syncFolder stops retrying
  // it every poll (body IS NULL doubles as "needs fetch").
  const text = typeof parsed.text === 'string' ? parsed.text.slice(0, MAX_BODY_CHARS) : '';
  const html = typeof parsed.html === 'string' ? parsed.html.slice(0, MAX_BODY_CHARS) : '';
  const attachments = (parsed.attachments || []).map((a) => ({
    filename: a.filename || a.cid || 'attachment',
    contentType: a.contentType || 'application/octet-stream',
    size: a.size ?? a.content?.length ?? 0,
    contentId: a.cid || null,
    inline: Boolean(a.cid && a.contentDisposition === 'inline'),
  }));
  Object.assign(m, {
    snippet:
      makeSnippet(text, html) ||
      (attachments.length ? `${attachments.length} 个附件（无正文）` : null),
    bodyText: text,
    bodyHtml: html,
    hasAttachments: attachments.length > 0,
    attachments,
    messageId: m.messageId || normalizeMessageId(parsed.messageId),
    threadKey: m.threadKey || threadKey({}, parsed),
    inReplyTo: m.inReplyTo || normalizeMessageId(parsed.inReplyTo),
    references: m.references.length ? m.references : normalizeRefs(parsed.references),
  });
  return m;
}

async function syncFolder(client, cfg, folder, pollCount) {
  const lock = await client.getMailboxLock(folder.path);
  try {
    const state = await getSyncState(cfg.account, folder.path);
    // getMailboxLock() returns only {path, release}; SELECTED metadata lives
    // on client.mailbox.
    const uidValidity = Number(client.mailbox?.uidValidity ?? 0);
    const validityChanged = state.uid_validity && uidValidity && String(uidValidity) !== String(state.uid_validity);
    const resync = !state.initial_sync_done || validityChanged;
    const cursor = resync ? 0 : Number(state.last_uid || 0);

    if (pollCount % FLAG_REFRESH_EVERY_POLLS === 0 && cursor > 0) {
      const hi = cursor;
      const lo = Math.max(1, hi - FRESH_UIDS);
      for await (const msg of client.fetch({ uid: `${lo}:${hi}` }, { uid: true, flags: true }, { uid: true })) {
        await pool.query(
          'UPDATE mail_messages SET unread = $4, flagged = $5, updated_at = now() WHERE mailbox = $1 AND folder = $2 AND uid = $3',
          [cfg.account, folder.path, String(msg.uid), !hasFlag(msg.flags, '\\Seen'), hasFlag(msg.flags, '\\Flagged')],
        );
      }
    }

    const range = cursor > 0 ? `${cursor + 1}:*` : '1:*';
    const headers = [];
    for await (const msg of client.fetch(
      { uid: range },
      { uid: true, envelope: true, flags: true, size: true },
      { uid: true },
    )) {
      if (msg.uid === undefined) continue;
      headers.push(headerRow(folder.path, cfg.account, msg));
    }
    headers.sort((a, b) => Number(a.uid) - Number(b.uid));

    // IMAP sequence sets are inclusive of the highest existing UID: `29:*`
    // still returns UID 28 when 28 is the newest message. Without this filter a
    // quiet mailbox reports "1 new header" on every poll and re-upserts the
    // same row forever (which also keeps the idle backoff from ever engaging).
    const freshHeaders =
      cursor > 0 ? headers.filter((h) => Number(h.uid) > cursor) : headers;

    let maxUid = cursor;
    for (const h of freshHeaders) maxUid = Math.max(maxUid, Number(h.uid));

    // Bodies: newest BODIES_PER_POLL not yet fetched (initial sync paces
    // itself across polls; incremental drift is always caught in one pass).
    const needBodies = await pool.query(
      `SELECT uid FROM mail_messages
        WHERE mailbox = $1 AND folder = $2 AND body_text IS NULL AND body_html IS NULL
        ORDER BY uid::bigint DESC LIMIT $3`,
      [cfg.account, folder.path, BODIES_PER_POLL],
    );
    const bodyUids = new Set(resync ? freshHeaders.slice(-BODIES_PER_POLL).map((h) => h.uid) : needBodies.rows.map((r) => r.uid));
    const byUid = new Map(freshHeaders.map((h) => [h.uid, h]));

    for (const uid of bodyUids) {
      let sourceRow = byUid.get(uid);
      if (!sourceRow) {
        // Body of an older row we already have headers for.
        sourceRow = headerRow(folder.path, cfg.account, { uid });
      }
      let fetched = null;
      for await (const msg of client.fetch({ uid: String(uid) }, { uid: true, source: true }, { uid: true })) {
        fetched = msg;
      }
      if (!fetched?.source) continue;
      try {
        await applyParsed(sourceRow, fetched.source);
        await upsertMessage(sourceRow);
      } catch (error) {
        log(`body parse failed ${folder.path}#${uid}: ${error.message}`);
        // Store the header at least so the message shows in the list.
        await upsertMessage(sourceRow).catch(() => {});
      }
    }

    for (const h of freshHeaders) {
      if (bodyUids.has(h.uid)) continue;
      await upsertMessage(h);
    }

    await setSyncState(cfg.account, folder.path, {
      uidValidity,
      lastUid: maxUid || cursor,
      initialSyncDone: true,
      error: null,
    });
    if (freshHeaders.length) log(`${folder.path}: ${freshHeaders.length} new headers (cursor -> ${maxUid})`);
    return freshHeaders.length;
  } finally {
    lock.release();
  }
}

let pollCount = 0;

async function pollOnce() {
  const cfg = mailConfig();
  if (!cfg.account) {
    throw new Error('MAIL_ACCOUNT is not set');
  }
  const password = readMailPassword();
  if (!password) {
    throw new Error('no mailbox password: set MAIL_PASSWORD_FILE or MAIL_PASSWORD');
  }
  const client = await openMailbox(cfg, password);
  let newMessages = 0;
  try {
    const folders = resolveSyncFolders(await client.list(), cfg.folders);
    if (!folders.length) throw new Error('no syncable folders found via IMAP LIST');
    for (const folder of folders) {
      try {
        newMessages += await syncFolder(client, cfg, folder, pollCount);
      } catch (error) {
        log(`folder ${folder.path} failed: ${error.message}`);
        await setSyncState(cfg.account, folder.path, {
          ...(await getSyncState(cfg.account, folder.path)),
          error: error.message,
        }).catch(() => {});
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
  return newMessages;
}

async function main() {
  log(
    `starting; account=${process.env.MAIL_ACCOUNT || '(unset)'} interval=${POLL_INTERVAL_MS}ms idle=${POLL_IDLE_INTERVAL_MS}ms`,
  );
  let lastActivityAt = 0;
  let emptyPolls = 0;
  let waitMs = POLL_INTERVAL_MS;
  let lastLoggedWait = 0;
  for (;;) {
    pollCount += 1;
    const started = Date.now();
    let newMessages = 0;
    try {
      newMessages = await pollOnce();
    } catch (error) {
      log(`poll failed: ${error.message}`);
    }
    // MAIL_RUN_ONCE=1: single poll + exit code reflects failures (debug /
    // backfill-style one-offs).
    if (process.env.MAIL_RUN_ONCE === '1') {
      log('one-shot run finished');
      return;
    }

    if (newMessages > 0) {
      lastActivityAt = Date.now();
      emptyPolls = 0;
    } else {
      emptyPolls += 1;
    }
    const active =
      lastActivityAt > 0 && Date.now() - lastActivityAt < POLL_ACTIVE_WINDOW_MS;
    // 60s → 120s → idle cap (180s). Keeps a quiet inbox cheap while a burst of
    // mail still gets polled at the base cadence for a few minutes.
    waitMs = active
      ? POLL_INTERVAL_MS
      : Math.min(
          POLL_IDLE_INTERVAL_MS,
          POLL_INTERVAL_MS * 2 ** Math.min(emptyPolls, 8),
        );
    if (waitMs !== lastLoggedWait) {
      log(
        `poll interval ${waitMs / 1000}s` +
          (active ? ' (active)' : ` (${emptyPolls} empty polls)`),
      );
      lastLoggedWait = waitMs;
    }
    const elapsed = Date.now() - started;
    await new Promise((resolve) => setTimeout(resolve, Math.max(1000, waitMs - elapsed)));
  }
}

main().catch((error) => {
  console.error('[mail-collector] FATAL', error);
  process.exit(1);
});
