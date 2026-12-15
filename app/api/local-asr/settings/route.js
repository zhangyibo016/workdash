import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const BASE = String(
  process.env.MEETING_ASR_LOCAL_URL ||
    process.env.LOCAL_ASR_URL ||
    'http://local-asr:8000',
).replace(/\/$/, '');

async function call(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { detail: text.slice(0, 400) };
  }
  return { status: res.status, data };
}

function friendlyError(error) {
  const name = String(error?.name || '');
  const message = String(error?.message || error || '');
  if (name === 'TimeoutError' || name === 'AbortError' || /abort/i.test(message)) {
    return '请求超时（侧车可能正在加载模型或转写长音频）';
  }
  if (/fetch failed|ECONNREFUSED|ECONNRESET/i.test(message)) {
    return '连接被拒绝或中断（容器可能未启动）';
  }
  return message || '未知错误';
}

export async function GET() {
  const results = await Promise.allSettled([
    call('/v1/settings'),
    call('/health'),
    call('/v1/speaker/speakers'),
  ]);
  const [settingsRes, healthRes, speakersRes] = results;
  const settings = settingsRes.status === 'fulfilled' ? settingsRes.value : null;
  const health = healthRes.status === 'fulfilled' ? healthRes.value : null;
  const speakers =
    speakersRes.status === 'fulfilled' ? speakersRes.value : null;

  if (!settings || settings.status !== 200) {
    const error =
      settingsRes.status === 'rejected'
        ? friendlyError(settingsRes.reason)
        : '侧车返回异常';
    return NextResponse.json(
      {
        ok: false,
        error: `本地 ASR 侧车未响应：${error}`,
        upstream: settings?.data || null,
      },
      { status: 503 },
    );
  }
  return NextResponse.json({
    ok: true,
    ...settings.data,
    health: health && health.status === 200 ? health.data : null,
    speakers:
      speakers && speakers.status === 200 && Array.isArray(speakers.data?.speakers)
        ? speakers.data.speakers
        : [],
  });
}

export async function PATCH(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: '请求体必须是 JSON' },
      { status: 400 },
    );
  }
  try {
    const upstream = await call('/v1/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return NextResponse.json(upstream.data, { status: upstream.status });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: `保存失败：${error.message}` },
      { status: 503 },
    );
  }
}

export async function POST() {
  try {
    const upstream = await call('/v1/settings/reload', { method: 'POST' });
    return NextResponse.json(upstream.data, { status: upstream.status });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: `重载失败：${error.message}` },
      { status: 503 },
    );
  }
}