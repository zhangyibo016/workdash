import { NextResponse } from 'next/server';
import { query } from '@/lib/mail/db';
import { fetchMessageSource } from '@/lib/mail/lazy.js';
import { simpleParser } from 'mailparser';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/mail/attachments/[id]?name=<file>|&cid=<contentId>
 * Attachment bytes. Not cached in Postgres (the mirror stores metadata only):
 * the raw RFC822 source is fetched from IMAP on demand and the requested part
 * is extracted.
 */
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const wantName = searchParams.get('name');
    const wantCid = searchParams.get('cid');
    // ?view=1 → inline disposition so iframes render PDFs/images instead of
    // triggering a download (used by the /mail preview dialog).
    const asInline = searchParams.get('view') === '1';
    if (!wantName && !wantCid) {
      return NextResponse.json({ error: 'name or cid required' }, { status: 400 });
    }

    const { rows } = await query('SELECT * FROM mail_messages WHERE id = $1', [id]);
    if (!rows.length) return NextResponse.json({ error: 'not found' }, { status: 404 });
    const row = rows[0];

    const source = await fetchMessageSource(row.folder, row.uid);
    if (!source) return NextResponse.json({ error: 'message not fetchable from IMAP' }, { status: 502 });

    const parsed = await simpleParser(source, { skipImageLinks: true });
    const list = parsed.attachments || [];
    const match = list.find((a) => (wantCid ? a.cid === wantCid : (a.filename || '') === wantName));
    if (!match || !match.content?.length) {
      return NextResponse.json(
        { error: 'attachment not found', available: list.map((a) => a.filename || a.cid) },
        { status: 404 },
      );
    }

    return new Response(match.content, {
      headers: {
        'Content-Type': match.contentType || 'application/octet-stream',
        'Content-Length': String(match.content.length),
        'Content-Disposition': `${asInline || match.contentDisposition === 'inline' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(match.filename || 'attachment')}`,
        ...NO_STORE,
      },
    });
  } catch (error) {
    console.error('[api/mail/attachments/[id]]', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
