import { NextResponse } from 'next/server';
import {
  readPending,
  setPendingState,
  readSubmitReadyFiles,
} from '@/lib/mcp/yunguAgentTools';
import { executeCloudSubmit } from '@/lib/yungu/submitCore';
import { triggerCollectorRun } from '@/lib/yungu/runCollector';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

const NO_STORE = { 'Cache-Control': 'no-store' };

function bad(message, status = 400) {
  return NextResponse.json({ ok: false, error: message }, { status, headers: NO_STORE });
}

const SUBMIT_TTL_MS = 10 * 60 * 1000; // 与待确认过期时间一致，双重保险

/**
 * 弹窗里的确认/拒绝。
 *
 * 这是整个人工闸门的唯一放行点：确认码只有在这里才会变成"执行"，而
 * 这个端点没有对应的 MCP 工具、AI 碰不到 —— 它只接受浏览器弹窗的点击。
 * 拒绝则直接把记录标记掉。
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
  if (!/^[a-f0-9]{12}$/.test(code)) return bad('无效的确认码');

  const rec = readPending(code);
  if (!rec) return bad('待确认记录不存在或已过期', 410);

  const elapsed = Date.now() - Number(rec.createdAt || 0);
  if (elapsed > SUBMIT_TTL_MS) {
    return bad('确认时间已过，请让 AI 重新发起', 410);
  }
  if (rec.state !== 'pending') {
    return bad(`该提交已是 ${rec.state}，不能重复处理`, 409);
  }

  if (!approve) {
    setPendingState(code, 'rejected');
    return NextResponse.json({ ok: true, decided: 'rejected' }, { headers: NO_STORE });
  }

  setPendingState(code, 'submitting');
  try {
    const attachments = readSubmitReadyFiles(rec.files);
    const outcome = await executeCloudSubmit({
      taskId: rec.taskPublishId,
      text: rec.text,
      attachments,
    });
    setPendingState(code, 'done', { outcome });
    // 与 /api/yungu/submit 一致：云谷已收单，后台补跑一次采集器，让快照
    // 尽快把「未交」翻成「已交」。不 await，采集失败不影响本次确认结果。
    triggerCollectorRun('提交确认');
    return NextResponse.json(
      { ok: true, submitted: true, taskId: rec.taskPublishId, outcome },
      { headers: NO_STORE },
    );
  } catch (error) {
    const detail = { message: error.message || '提交失败', reason: error.reason || 'unknown' };
    setPendingState(code, 'failed', { error: detail });
    return NextResponse.json(
      { ok: false, submitted: false, error: detail.message, reason: detail.reason },
      { status: error.reason === 'session_expired' ? 401 : 502, headers: NO_STORE },
    );
  }
}