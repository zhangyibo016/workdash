import { NextResponse } from 'next/server';
import { readSession } from '@/lib/yungu/client';
import { detectContentType } from '@/lib/yungu/contentType';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const UPSTREAM_TIMEOUT_MS = 20_000;
const MAX_BYTES = 64 * 1024 * 1024;

const ALLOWED_HOSTS = new Set([
  'task.yungu.org',
  'assets.yungu.org',
  'yungu-public.oss-cn-hangzhou.aliyuncs.com',
  'yungu-common.oss-cn-hangzhou.aliyuncs.com',
]);

function allowList() {
  const hosts = new Set(ALLOWED_HOSTS);
  try {
    hosts.add(new URL(readSession().baseUrl).host);
  } catch {
    /* no session: fixed list still covers the image hosts */
  }
  return hosts;
}

/**
 * 作业要求里的图片走同源代理。
 *
 * 老师写的 taskDescription 直接引用云谷的图片地址：OSS 直链要求浏览器能出公网，
 * /api/preview_source_file 则没有 SESSION cookie 就返回一段「请刷新」JSON。
 * 浏览器两者都握不到凭证，图就挂了。这里由服务端代取：host 必须命中白名单
 * （云谷固定域名 + 会话里的 baseUrl 域），并带上 ~/.yungu/session.json 的
 * cookie，和附件代理同一套边界 —— 它不是开放代理。
 */
export async function GET(request) {
  const raw = new URL(request.url).searchParams.get('u');
  if (!raw) {
    return NextResponse.json({ ok: false, error: 'missing_url' }, { status: 400 });
  }
  let target;
  try {
    target = new URL(raw);
  } catch {
    return NextResponse.json({ ok: false, error: 'bad_url' }, { status: 400 });
  }
  if (target.protocol !== 'https:' || !allowList().has(target.host)) {
    return NextResponse.json({ ok: false, error: 'host_not_allowed' }, { status: 403 });
  }

  let session = null;
  try {
    session = readSession();
  } catch {
    /* public OSS links work without it */
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(target, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        accept: 'image/*,*/*',
        ...(session ? { cookie: `SESSION=${session.sessionId}; cookie-language=cn` } : {}),
      },
    });
    if (!res.ok || !res.body) {
      return NextResponse.json(
        { ok: false, error: 'upstream_error', status: res.status },
        { status: 502 },
      );
    }

    const declared = Number(res.headers.get('content-length') || 0);
    if (declared && declared > MAX_BYTES) {
      controller.abort();
      return NextResponse.json({ ok: false, error: 'too_large', bytes: declared }, { status: 413 });
    }

    // 与附件代理同样的处理：content-type 必须在响应头发出前定下来，所以先咬
    // 第一口，分类完再把这一段当第 0 块交还流。
    const reader = res.body.getReader();
    const first = await reader.read();
    const head = first.done ? Buffer.alloc(0) : Buffer.from(first.value);
    const type = detectContentType(head, '', res.headers.get('content-type'));

    let seen = head.length;
    let sentHead = false;
    const stream = new ReadableStream({
      async pull(streamController) {
        try {
          if (!sentHead) {
            sentHead = true;
            streamController.enqueue(head);
          }
          const next = await reader.read();
          if (next.done) {
            streamController.close();
            return;
          }
          seen += next.value.length;
          if (seen > MAX_BYTES) {
            controller.abort();
            streamController.close();
            return;
          }
          streamController.enqueue(next.value);
        } catch (e) {
          streamController.close();
        }
      },
      cancel() {
        controller.abort();
      },
    });

    return new Response(stream, {
      headers: {
        'content-type': type,
        'cache-control': 'private, max-age=3600',
        'x-yungu-image-proxy': 'ok',
      },
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'fetch_failed' }, { status: 502 });
  } finally {
    clearTimeout(timer);
  }
}
