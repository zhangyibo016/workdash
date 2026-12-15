// app/api/english/words/route.js — 顶栏单词轮播的数据源。
// 英语学习中心是内部边车（english-center:3030），浏览器直连不到，由这里
// 服务端代理并只挑「单词」（kind=word）学习项，返回顶栏要的最小字段。
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const ENGLISH_CENTER_URL = String(
  process.env.ENGLISH_CENTER_URL || 'http://english-center:3030',
).replace(/\/+$/, '');

export async function GET() {
  try {
    const res = await fetch(`${ENGLISH_CENTER_URL}/api/items?kind=word`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new Error(`english-center responded ${res.status}`);
    }
    const data = await res.json();
    const items = (Array.isArray(data.items) ? data.items : [])
      .filter((it) => it && it.text)
      .map((it) => ({
        id: it.id,
        text: String(it.text),
        meaning_zh: String(it.meaning_zh || ''),
        example_en: String(it.example_en || ''),
        difficulty: it.difficulty ?? 3,
        level: it.level ?? 0,
      }));
    return NextResponse.json(
      { items, count: items.length },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return NextResponse.json(
      { items: [], count: 0, error: error?.message || 'english-center unavailable' },
      { status: 502 },
    );
  }
}
