import { NextResponse } from 'next/server';
import { getCatalog } from '@/lib/control/magpieCatalog';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request) {
  const force = request.nextUrl.searchParams.get('refresh') === '1';
  const data = await getCatalog({ force });
  return NextResponse.json(data, {
    headers: { 'cache-control': 'no-store' },
  });
}