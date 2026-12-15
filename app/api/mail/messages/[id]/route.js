import { NextResponse } from 'next/server';
import { query } from '@/lib/mail/db';
import { ensureBody } from '@/lib/mail/lazy.js';
import { serializeMessage } from '@/lib/mail/serialize';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/mail/messages/[id] — one message with full body (lazily completed
 * from IMAP when the mirror only has headers).
 */
export async function GET(_request, { params }) {
  try {
    const { id } = await params;
    const { rows } = await query('SELECT * FROM mail_messages WHERE id = $1', [id]);
    if (!rows.length) {
      return NextResponse.json({ error: 'not found' }, { status: 404 });
    }
    const row = await ensureBody(rows[0]);
    return NextResponse.json({ message: serializeMessage(row, { full: true }) }, { headers: NO_STORE });
  } catch (error) {
    console.error('[api/mail/messages/[id]]', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
