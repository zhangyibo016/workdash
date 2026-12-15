import { NextResponse } from 'next/server';
import { getHermesConfig } from '@/lib/hermes/config';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// 会话详情响应里最贵的两个字段是 `tool_names`（整套工具 schema，实测约
// 62KB）和 `system_prompt`（约 23KB）。客户端从来不用它们，但每次切会话
// 都要为此多下载 80KB —— 远端访问时这就是肉眼可见的卡顿。
// 这个同源代理只把其余字段转发给浏览器；其余字段（message_count、
// last_activity_at、model_config、token/cost 统计等）原样保留，因为
// 会话对账和统计面板都依赖它们。
const DROPPED_FIELDS = ['tool_names', 'system_prompt'];

export async function GET(request, { params }) {
  const config = getHermesConfig();
  if (!config.configured) {
    return NextResponse.json(
      { error: 'Hermes is not configured' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const { id } = await params;
  if (!id) {
    return NextResponse.json(
      { error: 'Missing session id' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const profile = request.nextUrl.searchParams.get('profile');
  const upstream = new URL(
    `${config.dashboardUrl}/api/sessions/${encodeURIComponent(id)}`,
  );
  if (profile) upstream.searchParams.set('profile', profile);

  let response;
  try {
    response = await fetch(upstream, {
      headers: {
        'X-Hermes-Session-Token': config.sessionToken,
        Accept: 'application/json',
      },
      cache: 'no-store',
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: `Hermes gateway unreachable: ${error?.message || String(error)}`,
      },
      { status: 502, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const text = await response.text();
  if (!response.ok) {
    return new NextResponse(text, {
      status: response.status,
      headers: {
        'Content-Type':
          response.headers.get('content-type') || 'application/json',
        'Cache-Control': 'no-store',
      },
    });
  }

  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    return new NextResponse(text, {
      status: 200,
      headers: {
        'Content-Type':
          response.headers.get('content-type') || 'application/json',
        'Cache-Control': 'no-store',
      },
    });
  }

  // Some gateway builds wrap the row as {object, session}; the WorkDash
  // runtime expects the bare session object.
  const row =
    payload && typeof payload === 'object' && payload.session
      ? payload.session
      : payload;
  if (row && typeof row === 'object') {
    for (const field of DROPPED_FIELDS) delete row[field];
  }

  return NextResponse.json(row, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
