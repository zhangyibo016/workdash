import { NextResponse } from 'next/server';
import { getPushStatus } from '@/lib/push';

export const dynamic = 'force-dynamic';

/**
 * 客户端订阅所需的最小信息。
 * 公钥可公开；私钥永远不出服务端。
 */
export async function GET() {
  try {
    return NextResponse.json(await getPushStatus(), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('[push/status]', error);
    return NextResponse.json(
      { configured: false, publicKey: null, subscriptions: 0, secureContextRequired: true },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}