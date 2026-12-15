/**
 * app/api/bili/related/route.js — "up next" recommendations for a video.
 * GET /api/bili/related?bvid=BV…
 */

import { biliGetJson } from '@/lib/bili/client';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  const bvid = new URL(request.url).searchParams.get('bvid')?.trim();
  if (!/^BV[0-9A-Za-z]{8,12}$/.test(bvid || '')) {
    return Response.json({ error: 'bad_bvid' }, { status: 400 });
  }

  try {
    const payload = await biliGetJson(
      `https://api.bilibili.com/x/web-interface/archive/related?bvid=${bvid}`,
    );
    if (payload.code !== 0) {
      return Response.json(
        { error: 'bili_code', code: payload.code, message: payload.message },
        { status: 502 },
      );
    }
    const results = (payload.data || []).map((item) => ({
      bvid: item.bvid,
      title: item.title,
      author: item.owner?.name,
      duration: item.duration,
      play: item.stat?.view,
      pic: item.pic,
    }));
    return Response.json({ results });
  } catch (error) {
    return Response.json({ error: 'upstream_failed', message: String(error) }, { status: 502 });
  }
}
