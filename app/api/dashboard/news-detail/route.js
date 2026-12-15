import { NextResponse } from 'next/server';
import { getNewsDetail } from '@/lib/dashboard/newsDetail';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * POST /api/dashboard/news-detail
 * body: { text: string, date?: string, link?: string } — 早报条目原文 + 早报日期 + 原文链接（有就传，配图优先取文章头图）
 * 返回 { ok, key, detail, links, images, cached }；已生成过的直接命中缓存。
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'bad_json' }, { status: 400, headers: NO_STORE });
  }

  try {
    const result = await getNewsDetail({ text: body?.text, date: body?.date || null, link: body?.link || null });
    if (result.error) {
      return NextResponse.json({ ok: false, key: result.key, error: result.error }, { headers: NO_STORE });
    }
    return NextResponse.json({ ok: true, ...result }, { headers: NO_STORE });
  } catch (error) {
    console.error('[api/dashboard/news-detail]', error);
    return NextResponse.json(
      { ok: false, error: String(error?.message || error) },
      { status: 500, headers: NO_STORE },
    );
  }
}
