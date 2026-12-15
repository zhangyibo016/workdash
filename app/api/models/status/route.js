import { NextResponse } from 'next/server';
import { getGatewayStatus } from '@/lib/control/magpieCatalog';
import { gbrainSync, load, reindexStatus } from '@/lib/control/models';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request) {
  const force = request.nextUrl.searchParams.get('refresh') === '1';
  const gateway = await getGatewayStatus({ force });
  let sync = null;
  let reindex = null;
  try {
    sync = gbrainSync();
    reindex = reindexStatus();
    // Touch load() so a corrupt registry is reported by the existing loader
    // rather than silently ignored here.
    load();
  } catch {
    /* the status card is best-effort */
  }
  return NextResponse.json(
    { ...gateway, gbrain: sync, reindex },
    { headers: { 'cache-control': 'no-store' } },
  );
}