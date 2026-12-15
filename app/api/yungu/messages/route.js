import { NextResponse } from 'next/server';
import { readSnapshot, writeSnapshot } from '@/lib/yungu/snapshots';
import { unreadEntries, messageIds, toNumber } from '@/lib/yungu/messages';
import { markMessagesRead } from '@/lib/yungu/client';

export const dynamic = 'force-dynamic';

const NO_STORE = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
};

function json(payload, status = 200) {
  return NextResponse.json(payload, { status, headers: NO_STORE });
}

export async function GET() {
  const snapshot = readSnapshot('messages.json');
  const entries = unreadEntries(snapshot);
  return json({
    ok: snapshot.ok !== false,
    entries,
    total: entries.length,
    // What Yungu reported when the snapshot was taken; may exceed `total` only
    // if a page fetch failed, in which case it is a useful diagnostic.
    remoteUnreadTotal: toNumber(snapshot.unreadTotal),
    fetchedAt: snapshot.fetchedAt ?? null,
    status: readSnapshot('status.json'),
  });
}

/**
 * Mark unread messages read on the platform, then drop them from the local
 * snapshot. There is no server-side delete, so this read call *is* the delete:
 * the collector only ever pulls `read=false`, so a message that is read
 * remotely stops coming back, and removing it here stops it showing
 * immediately instead of at the next 10-minute collection.
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: '请求格式无效' }, 400);
  }

  const snapshot = readSnapshot('messages.json');
  const held = unreadEntries(snapshot);
  const heldIds = new Set(messageIds(held));

  let ids;
  if (body?.all === true) {
    ids = [...heldIds];
  } else {
    const requested = Array.isArray(body?.ids) ? body.ids : [body?.ids];
    const seen = new Set();
    ids = [];
    for (const raw of requested) {
      const id = toNumber(raw);
      // Only ever act on ids we are actually holding: the route must not become
      // an open proxy that lets the browser mark arbitrary messages read.
      if (id == null || !heldIds.has(id) || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }

  if (!ids.length) {
    const entries = held;
    return json({ ok: true, removed: 0, total: entries.length, entries });
  }

  try {
    await markMessagesRead(ids);
  } catch (error) {
    const status = error?.reason === 'session_expired' ? 401 : 502;
    return json({ ok: false, error: error?.message || '标记已读失败' }, status);
  }

  // Re-read before writing: the collector may have refreshed the snapshot while
  // the network call was in flight, and we must not clobber newer rows.
  const fresh = readSnapshot('messages.json');
  const remove = new Set(ids);
  const remaining = unreadEntries(fresh).filter(
    (message) => !remove.has(toNumber(message.messageId)),
  );

  const updated = {
    ...fresh,
    messages: remaining,
    // We only ever collect unread rows, so what remains *is* the unread count.
    // Keeping the old remote total here would make the next GET report a stale
    // number with no rows to back it.
    unreadTotal: remaining.length,
    total: remaining.length,
    updatedAt: new Date().toISOString(),
  };
  writeSnapshot('messages.json', updated);

  return json({
    ok: true,
    removed: ids.length,
    total: remaining.length,
    entries: remaining,
  });
}
