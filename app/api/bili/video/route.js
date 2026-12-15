/**
 * app/api/bili/video/route.js — video metadata (title, cover, cid list).
 * GET /api/bili/video?bvid=BV… → { title, pic, owner, pages: [{ cid, part }] }
 */

import { biliGetJson } from '@/lib/bili/client';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  const bvid = new URL(request.url).searchParams.get('bvid')?.trim();
  if (!/^BV[0-9A-Za-z]{8,12}$/.test(bvid || '')) {
    return Response.json({ error: 'bad_bvid' }, { status: 400 });
  }

  try {
    const payload = await biliGetJson(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`);
    if (payload.code !== 0) {
      return Response.json(
        { error: 'bili_code', code: payload.code, message: payload.message },
        { status: 502 },
      );
    }
    const data = payload.data;
    return Response.json({
      bvid: data.bvid,
      title: data.title,
      desc: data.desc,
      pic: data.pic,
      owner: data.owner?.name,
      duration: data.duration,
      pages: (data.pages || []).map((page) => ({ cid: page.cid, part: page.part })),
    });
  } catch (error) {
    return Response.json({ error: 'upstream_failed', message: String(error) }, { status: 502 });
  }
}
