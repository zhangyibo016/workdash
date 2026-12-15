/**
 * POST /api/monitor/purge — 释放宿主运行内存（资源监控页「一键清理运行内存」）。
 *
 * app 容器无特权，写不了 /proc/sys/vm/drop_caches，这里只做代理：转发给特权
 * 助手 services/host-purge，由它在宿主侧执行 sync + drop_caches，并回传前后
 * 读数。地址由 MEMORY_PURGE_URL 指定（默认 compose 内的 host-purge:9105）。
 *
 * 助手不可达时返回 502 + 可读提示，监控页其余功能不受影响。
 */

import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const PURGE_URL = (process.env.MEMORY_PURGE_URL || 'http://host-purge:9105').replace(/\/+$/, '');

export async function POST() {
  try {
    const res = await fetch(`${PURGE_URL}/purge`, {
      method: 'POST',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.ok === false) {
      return NextResponse.json(
        {
          ok: false,
          error: json?.error || 'purge_failed',
          message: json?.message || `清理助手返回 HTTP ${res.status}`,
        },
        { status: res.status === 403 ? 403 : 502, headers: { 'cache-control': 'no-store' } },
      );
    }
    return NextResponse.json(json, { headers: { 'cache-control': 'no-store' } });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: 'purge_unreachable',
        message: `清理助手不可达（${PURGE_URL}）：${String(err?.message || err)}。确认 host-purge 服务已启动。`,
      },
      { status: 502, headers: { 'cache-control': 'no-store' } },
    );
  }
}
