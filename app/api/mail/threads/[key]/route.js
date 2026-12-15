import { NextResponse } from 'next/server';
import { query } from '@/lib/mail/db';
import { mailConfig } from '@/lib/mail/config';
import { ensureBody } from '@/lib/mail/lazy.js';
import { serializeMessage } from '@/lib/mail/serialize';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/mail/threads/[key]?markRead=1
 * All messages of one thread, oldest first. Rows without a cached body are
 * completed from IMAP on demand (bounded per request). When markRead=1, the
 * thread's unread messages are marked read in the mirror (the UI calls this
 * when opening a thread; the IMAP-side flag sync happens via POST /api/mail/flags).
 */
export async function GET(request, { params }) {
  try {
    const cfg = mailConfig();
    if (!cfg.account) {
      return NextResponse.json({ error: 'mail not configured' }, { status: 503 });
    }
    const { key: threadKey } = await params;
    const markRead = new URL(request.url).searchParams.get('markRead') === '1';

    const { rows } = await query(
      `SELECT * FROM mail_messages
        WHERE mailbox = $1 AND thread_key = $2
        ORDER BY date ASC NULLS LAST, uid::bigint ASC
        LIMIT 100`,
      [cfg.account, threadKey],
    );

    let completed = 0;
    const messages = [];
    for (const row of rows) {
      let r = row;
      if (r.body_text == null && r.body_html == null && completed < 10) {
        r = await ensureBody(r);
        completed += 1;
      }
      messages.push(serializeMessage(r, { full: true }));
    }

    if (markRead && messages.length) {
      const unreadIds = messages.filter((m) => m.unread).map((m) => m.id);
      if (unreadIds.length) {
        await query(
          'UPDATE mail_messages SET unread = false, updated_at = now() WHERE id = ANY($1::text[]) AND unread',
          [unreadIds],
        );
        for (const m of messages) m.unread = false;
      }
    }

    return NextResponse.json({ threadKey, messages }, { headers: NO_STORE });
  } catch (error) {
    console.error('[api/mail/threads/[key]]', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
