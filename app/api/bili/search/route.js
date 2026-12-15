/**
 * app/api/bili/search/route.js — anonymous wbi-signed Bilibili search.
 * GET /api/bili/search?q=<keyword> → { results: [...] }
 */

import { biliGetJson, wbiQuery } from '@/lib/bili/client';

export const dynamic = 'force-dynamic';

function stripTags(text) {
  return String(text || '').replace(/<[^>]+>/g, '');
}

export async function GET(request) {
  const keyword = new URL(request.url).searchParams.get('q')?.trim();
  if (!keyword) {
    return Response.json({ error: 'missing_q' }, { status: 400 });
  }

  try {
    const query = await wbiQuery({ keyword });
    const payload = await biliGetJson(
      `https://api.bilibili.com/x/web-interface/wbi/search/all/v2?${query}`,
      'https://search.bilibili.com/',
    );
    if (payload.code !== 0) {
      return Response.json(
        { error: 'bili_code', code: payload.code, message: payload.message },
        { status: 502 },
      );
    }
    const block = (payload.data?.result || []).find((item) => item.result_type === 'video');
    const results = (block?.data || []).map((item) => ({
      bvid: item.bvid,
      title: stripTags(item.title),
      author: item.author,
      duration: item.duration,
      play: item.play,
      danmaku: item.video_review,
      pic: item.pic,
      pubdate: item.pubdate,
    }));
    return Response.json({ results });
  } catch (error) {
    return Response.json({ error: 'upstream_failed', message: String(error) }, { status: 502 });
  }
}
