/**
 * GET /api/opencode-usage — 本机 OpenCode 各会话（对话）的 token 用量。
 *
 * 数据来自宿主机 opencode HTTP server（OPENCODE_SERVER_URL），只读、无副作用。
 * 返回 { ok, fetchedAt, totals, sessions, truncated }；每个会话带 token 分项、
 * 花费、模型、目录与最近活动时间。未配置服务地址时 ok:false（error:not_configured）。
 */

import { NextResponse } from 'next/server';

import {
  fetchOpencodeUsage,
  opencodeUsageConfigured,
} from '@/lib/opencodeUsage';

export const dynamic = 'force-dynamic';

export async function GET() {
  if (!opencodeUsageConfigured()) {
    return NextResponse.json(
      {
        ok: false,
        error: 'not_configured',
        message: '未配置 OPENCODE_SERVER_URL',
      },
      { status: 500 },
    );
  }

  try {
    const payload = await fetchOpencodeUsage();
    return NextResponse.json(
      { ok: true, ...payload },
      { headers: { 'cache-control': 'no-store' } },
    );
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error: 'upstream_error',
        message: `读取 opencode 用量失败：${String(error?.message || error)}`,
      },
      { status: 502 },
    );
  }
}
