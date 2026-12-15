import { NextResponse } from 'next/server';
import { getBoard } from '@/lib/dashboard/board';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/dashboard/suggestions[?force=1]
 * 工作台首页的 AI 建议版面。force=1 只在用户点「刷新」时使用（预算内）。
 */
export async function GET(request) {
  const force = request.nextUrl.searchParams.get('force') === '1';
  try {
    const board = await getBoard({ force, source: force ? 'manual' : 'view' });
    return NextResponse.json(board, { headers: NO_STORE });
  } catch (error) {
    console.error('[api/dashboard/suggestions]', error);
    return NextResponse.json(
      { ok: false, error: String(error?.message || error) },
      { status: 500, headers: NO_STORE },
    );
  }
}

/** POST = 手动刷新（同 GET ?force=1，单独留一个语义清晰的入口）。 */
export async function POST() {
  try {
    const board = await getBoard({ force: true, source: 'manual' });
    return NextResponse.json(board, { headers: NO_STORE });
  } catch (error) {
    console.error('[api/dashboard/suggestions POST]', error);
    return NextResponse.json(
      { ok: false, error: String(error?.message || error) },
      { status: 500, headers: NO_STORE },
    );
  }
}
