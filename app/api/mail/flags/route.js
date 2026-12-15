import { NextResponse } from 'next/server';
import { query } from '@/lib/mail/db';
import { syncFlagsToImap } from '@/lib/mail/imap.js';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_IMAP_MIRROR = 30;

/**
 * POST /api/mail/flags  { ids: [messageId...], unread?: bool, starred?: bool }
 * Updates the mirror immediately, then best-effort mirrors the flags back to
 * the IMAP server (so webmail stays consistent). The IMAP step is capped per
 * request; remaining drift converges on the next collector flag refresh.
 */
export async function POST(request) {
  try {
    const body = await request.json();
    const ids = Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === 'string').slice(0, 200) : [];
    const sets = {};
    if (typeof body.unread === 'boolean') sets.unread = body.unread;
    if (typeof body.starred === 'boolean') sets.flagged = body.starred;
    if (!ids.length || !Object.keys(sets).length) {
      return NextResponse.json({ error: 'ids and at least one of unread/starred required' }, { status: 400 });
    }

    const cols = Object.keys(sets);
    const params = [ids];
    const assignments = cols.map((col, i) => {
      params.push(sets[col]);
      return `${col} = $${i + 2}`;
    });
    const { rows } = await query(
      `UPDATE mail_messages
          SET ${assignments.join(', ')}, updated_at = now()
        WHERE id = ANY($1::text[])
        RETURNING folder, uid, unread, flagged`,
      params,
    );

    let imap = { ok: 0, failed: 0, error: null };
    if (rows.length) {
      const updates = rows.slice(0, MAX_IMAP_MIRROR).map((r) => ({
        folder: r.folder,
        uid: r.uid,
        unread: r.unread,
        flagged: r.flagged,
      }));
      try {
        imap = await syncFlagsToImap(updates);
      } catch (error) {
        imap = { ok: 0, failed: updates.length, error: error.message };
      }
    }

    return NextResponse.json(
      { updated: rows.length, imap, warning: imap.error || (imap.failed ? `${imap.failed} 封未能同步回服务器` : null) },
      { headers: NO_STORE },
    );
  } catch (error) {
    console.error('[api/mail/flags]', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
