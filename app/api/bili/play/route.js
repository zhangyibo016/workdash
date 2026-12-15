/**
 * app/api/bili/play/route.js — anonymous play URL (html5 progressive mp4).
 * GET /api/bili/play?bvid=BV…&cid=…
 *
 * `platform=html5` + `fnval=0` makes Bilibili return a single progressive mp4
 * in `durl` instead of a DASH manifest — a plain <video> element can play it,
 * and seeking rides on Range requests the stream route forwards. Anonymous
 * quality tops out at 720p; that is the price of not being logged in.
 */

import { biliGetJson, wbiQuery } from '@/lib/bili/client';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  const params = new URL(request.url).searchParams;
  const bvid = params.get('bvid')?.trim();
  const cid = params.get('cid')?.trim();
  if (!/^BV[0-9A-Za-z]{8,12}$/.test(bvid || '') || !/^\d+$/.test(cid || '')) {
    return Response.json({ error: 'bad_params' }, { status: 400 });
  }

  try {
    const query = await wbiQuery({
      bvid,
      cid,
      qn: '64',
      platform: 'html5',
      high_quality: '1',
      otype: 'json',
      fnver: 0,
      fnval: 0,
    });
    const payload = await biliGetJson(
      `https://api.bilibili.com/x/player/wbi/playurl?${query}`,
      // 实测带视频页路径的 Referer（/video/BV…/）会触发 B 站 WAF 的 412，首页
      // Referer 反而稳定 200 —— 见 bili_probe2 的变体对照。
      'https://www.bilibili.com/',
    );
    if (payload.code !== 0) {
      return Response.json(
        { error: 'bili_code', code: payload.code, message: payload.message },
        { status: 502 },
      );
    }
    const durl = payload.data?.durl?.[0];
    if (!durl?.url) {
      return Response.json({ error: 'no_stream' }, { status: 502 });
    }
    return Response.json({
      url: durl.url,
      size: durl.size,
      lengthMs: payload.data.timelength,
      quality: payload.data.quality,
      format: payload.data.format,
    });
  } catch (error) {
    return Response.json({ error: 'upstream_failed', message: String(error) }, { status: 502 });
  }
}
