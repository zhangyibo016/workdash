/**
 * GET /api/dashboard/news-image?u=<https 图片 URL>
 *
 * 新闻配图的浏览器直连经常失败（美国新闻站 CDN 国内访问超时/防盗链），
 * 这里由服务端经出网代理抓图后中转给浏览器，并落盘缓存（同一张图只抓一次）。
 * 只允许 https 图片 URL，非图片响应一律 404。
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { externalFetch } from '@/lib/dashboard/news';
import { dashboardDir } from '@/lib/dashboard/store';

export const dynamic = 'force-dynamic';

const FETCH_TIMEOUT_MS = 15000;
const MAX_BYTES = 5 * 1024 * 1024;

const EXT_BY_TYPE = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
};

export async function GET(request) {
  const url = new URL(request.url).searchParams.get('u') || '';
  if (!/^https:\/\/[^\s]+$/i.test(url) || /[<>"']/.test(url)) {
    return NextResponse.json({ ok: false, error: 'bad_url' }, { status: 400 });
  }

  const dir = path.join(dashboardDir(), 'img-cache');
  const key = crypto.createHash('sha1').update(url).digest('hex');
  const lockPath = path.join(dir, `${key}.lock`);

  // 先查缓存。
  try {
    const entries = await fs.readdir(dir);
    const hit = entries.find((name) => name.startsWith(`${key}.`) && !name.endsWith('.lock'));
    if (hit) {
      const body = await fs.readFile(path.join(dir, hit));
      const type = Object.entries(EXT_BY_TYPE).find(([, ext]) => hit.endsWith(`.${ext}`))?.[0] || 'image/jpeg';
      return new NextResponse(body, {
        headers: { 'content-type': type, 'cache-control': 'public, max-age=604800', 'x-cache': 'hit' },
      });
    }
  } catch {
    /* 目录不存在，走抓取 */
  }

  // 经代理抓源图。
  let response;
  try {
    response = await externalFetch(url, {
      timeoutMs: FETCH_TIMEOUT_MS,
      headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)', accept: 'image/*' },
    });
  } catch {
    return NextResponse.json({ ok: false, error: 'fetch_failed' }, { status: 404 });
  }
  const type = (response.headers.get('content-type') || '').split(';')[0].trim();
  if (!response.ok || !EXT_BY_TYPE[type]) {
    return NextResponse.json({ ok: false, error: 'not_image', status: response.status }, { status: 404 });
  }
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length === 0 || body.length > MAX_BYTES) {
    return NextResponse.json({ ok: false, error: 'bad_size' }, { status: 404 });
  }

  // 落盘缓存（异步写，不阻塞返回；用 .lock 避免半截文件被读到）。
  try {
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${key}.${EXT_BY_TYPE[type]}`);
    await fs.writeFile(lockPath, '1');
    await fs.writeFile(file, body);
    await fs.unlink(lockPath).catch(() => {});
  } catch {
    /* 缓存写失败不影响本次返回 */
  }

  return new NextResponse(body, {
    headers: { 'content-type': type, 'cache-control': 'public, max-age=604800', 'x-cache': 'miss' },
  });
}
