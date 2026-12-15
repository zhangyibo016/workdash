import { NextResponse } from 'next/server';
import { listPendingFiles } from '@/lib/mcp/yunguAgentTools';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * 弹窗轮询：把"AI 想提交、还在等你确认"的记录返回给页面。
 * 不暴露文件绝对路径，只给文件名和大小。
 */
export async function GET() {
  const pending = listPendingFiles()
    .filter((rec) => rec.state === 'pending' || rec.state === 'submitting')
    .map((rec) => ({
      code: rec.code,
      state: rec.state,
      taskPublishId: rec.taskPublishId,
      taskTitle: rec.taskTitle ?? null,
      text: rec.text,
      files: (rec.files || []).map((f) => ({ name: f.name, size: f.size })),
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
    }));
  return NextResponse.json({ ok: true, pending }, { headers: NO_STORE });
}