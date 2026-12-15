import { NextResponse } from 'next/server';
import {
  decidePendingAction,
  PENDING_TTL_MS,
  readPending,
} from '@/lib/mcp/pendingActions';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

const NO_STORE = { 'Cache-Control': 'no-store' };

function bad(message, status = 400) {
  return NextResponse.json(
    { ok: false, error: message },
    { status, headers: NO_STORE },
  );
}

/**
 * 写操作的执行放行点。
 *
 * 只有浏览器里的 ActionAutoRun 会请求这里；它没有对应的 MCP 工具，AI 碰不到。
 * 默认（approve=true）自动执行 executor，2 秒内点「拒绝执行」则直接标记拒绝。
 * TTL 与 pendingActions 的 10 分钟一致，双重保险。
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return bad('请求体不是合法 JSON');
  }
  const code = String(body?.code ?? '').trim();
  const approve = body?.approve === true;
  if (!/^[a-f0-9]{16}$/.test(code)) return bad('无效的确认码');

  const rec = readPending(code);
  if (!rec) return bad('待确认记录不存在或已过期', 410);
  if (Date.now() - Number(rec.createdAt || 0) > PENDING_TTL_MS) {
    return bad('确认时间已过，请让 AI 重新发起', 410);
  }

  try {
    const outcome = await decidePendingAction(code, { approve });
    return NextResponse.json({ ok: true, ...outcome }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error: error.message || '执行失败',
        reason: error.reason || 'unknown',
      },
      { status: error.reason === 'conflict' ? 409 : 502, headers: NO_STORE },
    );
  }
}
