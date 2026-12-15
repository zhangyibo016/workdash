import { NextResponse } from 'next/server';
import { query } from '@/lib/mail/db';
import { mailConfig } from '@/lib/mail/config';
import { serializeMessage } from '@/lib/mail/serialize';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/mail/threads?q=&folder=&unread=1&starred=1&before=<ISO>&limit=
 * Thread list for one mailbox: newest message per thread_key, with counts.
 * Threads whose older messages lack bodies are still listed — the bodies are
 * completed lazily when the thread is opened (see app/api/mail/threads/[key]).
 */
export async function GET(request) {
  try {
    const cfg = mailConfig();
    if (!cfg.account) {
      return NextResponse.json({ error: 'mail not configured' }, { status: 503 });
    }
    const { searchParams } = new URL(request.url);
    const q = (searchParams.get('q') || '').trim();
    const folder = (searchParams.get('folder') || '').trim();
    const unreadOnly = searchParams.get('unread') === '1';
    const starred = searchParams.get('starred') === '1';
    const before = searchParams.get('before');
    const limit = Math.min(Number.parseInt(searchParams.get('limit') || '50', 10) || 50, 200);

    const params = [cfg.account];
    let where = 'WHERE m.mailbox = $1 AND m.date IS NOT NULL';
    if (folder) {
      params.push(folder);
      where += ` AND m.folder = $${params.length}`;
    }
    if (unreadOnly) {
      params.push(true);
      where += ` AND m.unread = $${params.length}`;
    }
    if (starred) {
      params.push(true);
      where += ` AND m.flagged = $${params.length}`;
    }
    if (before) {
      params.push(before);
      where += ` AND m.date < $${params.length}::timestamptz`;
    }
    if (q) {
      params.push(`%${q}%`);
      const p = params.length;
      where += ` AND (
        m.subject ILIKE $${p} OR m.from_name ILIKE $${p} OR m.from_email ILIKE $${p}
        OR m.snippet ILIKE $${p} OR m.body_text ILIKE $${p}
      )`;
    }

    const result = await query(
      `WITH latest AS (
         SELECT DISTINCT ON (m.thread_key) m.*
           FROM mail_messages m
           ${where}
         ORDER BY m.thread_key, m.date DESC NULLS LAST, m.uid::bigint DESC
       )
       SELECT l.*,
              (SELECT count(*) FROM mail_messages x
                WHERE x.mailbox = $1 AND x.thread_key = l.thread_key) AS thread_total,
              (SELECT count(*) FROM mail_messages x
                WHERE x.mailbox = $1 AND x.thread_key = l.thread_key AND x.unread) AS thread_unread
         FROM latest l
        ORDER BY l.date DESC NULLS LAST
        LIMIT $${params.length + 1}`,
      [...params, limit + 1],
    );

    const hasMore = result.rows.length > limit;
    const threads = result.rows.slice(0, limit).map((row) => ({
      ...serializeMessage(row),
      messageCount: Number(row.thread_total),
      unreadCount: Number(row.thread_unread),
    }));
    return NextResponse.json(
      { threads, hasMore, nextBefore: hasMore && threads.length ? threads[threads.length - 1].date : null },
      { headers: NO_STORE },
    );
  } catch (error) {
    console.error('[api/mail/threads]', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
