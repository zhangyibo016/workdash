import { NextResponse } from 'next/server';
import { query } from '@/lib/mail/db';
import { mailConfig } from '@/lib/mail/config';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/mail/summary — unread/total counts per folder + sync health, for
 * the Mail panel header and sidebar badge.
 */
export async function GET() {
  try {
    const cfg = mailConfig();
    if (!cfg.account) {
      return NextResponse.json({ configured: false }, { headers: NO_STORE });
    }
    const [counts, sync] = await Promise.all([
      query(
        `SELECT folder, count(*)::int AS total,
                count(*) FILTER (WHERE unread)::int AS unread
           FROM mail_messages WHERE mailbox = $1 GROUP BY folder`,
        [cfg.account],
      ),
      query(
        `SELECT folder, last_sync_at AS "lastSyncAt", last_error AS "lastError"
           FROM mail_sync_state WHERE mailbox = $1`,
        [cfg.account],
      ),
    ]);
    const totalUnread = counts.rows.reduce((n, r) => n + (r.folder.toUpperCase() === 'INBOX' ? r.unread : 0), 0);
    return NextResponse.json(
      { configured: true, account: cfg.account, folders: counts.rows, totalUnread, sync: sync.rows },
      { headers: NO_STORE },
    );
  } catch (error) {
    console.error('[api/mail/summary]', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
