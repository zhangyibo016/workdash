/**
 * app/api/bili/popular/route.js — Bilibili popular feed (start page content).
 * GET /api/bili/popular?pn=1
 */

import { biliGetJson } from '@/lib/bili/client';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  const pn = Number(new URL(request.url).searchParams.get('pn')) || 1;
  if (pn < 1 || pn > 50) {
    return Response.json({ error: 'bad_pn' }, { status: 400 });
  }

  try {
    const payload = await biliGetJson(
      `https://api.bilibili.com/x/web-interface/popular?ps=20&pn=${pn}`,
    );
    if (payload.code !== 0) {
      return Response.json(
        { error: 'bili_code', code: payload.code, message: payload.message },
        { status: 502 },
      );
    }
    const results = (payload.data?.list || []).map((item) => ({
      bvid: item.bvid,
      title: item.title,
      author: item.owner?.name,
      duration: item.duration,
      play: item.stat?.view,
      pic: item.pic,
    }));
    return Response.json({ results, hasMore: Boolean(payload.data?.has_more) });
  } catch (error) {
    return Response.json({ error: 'upstream_failed', message: String(error) }, { status: 502 });
  }
}
