import { NextResponse } from 'next/server';
import { runCollectorOnce } from '@/lib/yungu/runCollector';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// 手动刷新与「提交后自动重跑」共用 lib/yungu/runCollector 的同一入口：
// 跑的就是定时守护进程那段代码，两者永远不会走岔。
export async function POST() {
  const result = await runCollectorOnce();

  if (result.error === 'collector_missing') {
    return NextResponse.json(
      { ok: false, error: 'collector_missing', message: result.message },
      { status: 500, headers: { 'cache-control': 'no-store' } },
    );
  }
  if (result.error === 'busy') {
    return NextResponse.json(
      { ok: false, error: 'busy', message: result.message },
      { status: 409, headers: { 'cache-control': 'no-store' } },
    );
  }
  if (!result.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: 'collector_failed',
        message: result.message,
        detail: result.detail,
        tail: result.tail,
      },
      { status: 502, headers: { 'cache-control': 'no-store' } },
    );
  }

  return NextResponse.json(
    { ok: true, tail: result.tail },
    { headers: { 'cache-control': 'no-store' } },
  );
}
