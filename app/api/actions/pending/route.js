import { NextResponse } from 'next/server';
import { listPendingActions, redactPending } from '@/lib/mcp/pendingActions';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * 确认弹窗轮询端点：返回 AI 通过 workdash_action_prepare 发起、还在等人类确认
 * 的写操作。和 yungu 提交弹窗一样，这个端点没有对应的 MCP 工具 —— AI 只能
 * 发起待确认记录，看不到也改不了这里决定执行与否。
 */
export async function GET() {
  const actions = listPendingActions()
    .filter((rec) => rec.state === 'pending' || rec.state === 'running')
    .map(redactPending);
  return NextResponse.json({ ok: true, actions }, { headers: NO_STORE });
}