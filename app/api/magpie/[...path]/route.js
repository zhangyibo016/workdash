import { NextResponse } from 'next/server';
import { magpieFetch } from '@/lib/magpie';
import { configurationRequestError } from '@/lib/settings/requestGuard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Proxy to the local magpie gateway: /api/magpie/<path> -> <gateway>/<path>.
 *
 * The admin key stays server-side (it is a write-only setting), and magpie
 * refuses any request carrying an Origin or Sec-Fetch-* header — which a
 * browser always sends — so the browser never talks to magpie directly.
 */
const ALLOWED_PREFIXES = ['v1/', 'api/'];

async function proxy(request, context, method) {
  const denied = configurationRequestError(request);
  if (denied) return NextResponse.json({ error: denied }, { status: 403 });

  const params = await context.params;
  const raw = Array.isArray(params?.path)
    ? params.path.join('/')
    : String(params?.path || '');
  const path = raw.replace(/^\/+/, '');
  if (!path || !ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return NextResponse.json(
      { error: `不支持的 magpie 路径：${path || '(空)'}` },
      { status: 404 },
    );
  }

  let body;
  if (method !== 'GET') {
    const text = await request.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        return NextResponse.json({ error: '请求体不是合法 JSON' }, { status: 400 });
      }
    }
  }

  const search = request.nextUrl.searchParams.toString();
  const result = await magpieFetch(`/${path}${search ? `?${search}` : ''}`, {
    method,
    body,
  });
  const payload =
    result.data ?? { error: { message: `magpie 无响应（HTTP ${result.status}）` } };
  return NextResponse.json(payload, {
    status: result.ok ? 200 : result.status || 502,
  });
}

export async function GET(request, context) {
  return proxy(request, context, 'GET');
}

export async function POST(request, context) {
  return proxy(request, context, 'POST');
}

export async function PUT(request, context) {
  return proxy(request, context, 'PUT');
}

export async function DELETE(request, context) {
  return proxy(request, context, 'DELETE');
}
