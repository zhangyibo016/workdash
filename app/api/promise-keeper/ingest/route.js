/**
 * POST /api/promise-keeper/ingest — 候选承诺入口（fire-and-forget）。
 *
 * 两个常驻服务往这里投：
 *   • services/dingtalk-monitor：本人手打的消息 + AI 代发的承诺回复
 *   • services/dingtalk-minutes：听记转写文本（整段，让判定器自己找说话人）
 *
 * 只做粗筛预检（明显不含承诺字样直接 204，省得空跑），判定/入账在后台跑，
 * 永不阻塞消息链路。
 */

import { NextResponse } from 'next/server';
import { PROMISE_HINT_RE, ingestPromise } from '@/lib/promiseKeeper';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: '请求体不是合法 JSON' }, { status: 400 });
  }
  const content = String(body?.content || '').trim();
  if (!content) {
    return NextResponse.json({ ok: false, error: 'content 不能为空' }, { status: 400 });
  }
  const source = ['chat', 'minutes', 'manual'].includes(body?.source)
    ? body.source
    : 'chat';

  // 粗筛不命中直接回，不进判定（判定要花一次模型调用）。
  if (!PROMISE_HINT_RE.test(content)) {
    return NextResponse.json({ ok: true, skipped: 'no-hint' });
  }

  // 后台跑：判定失败/模型抖动都不影响调用方。
  ingestPromise({
    source,
    content,
    speaker: String(body?.speaker || ''),
    conversationId: body?.conversationId ? String(body.conversationId) : '',
    conversationTitle: body?.conversationTitle ? String(body.conversationTitle) : '',
    sourceRef: body?.sourceRef ? String(body.sourceRef) : '',
    occurredAt: body?.occurredAt ? String(body.occurredAt) : '',
    isSingle: body?.isSingle === true,
    otherPartyHint: body?.otherPartyHint ? String(body.otherPartyHint) : '',
    // AI 代发（dws 脚本回的话）一律不入账：那不是本人许下的承诺。
    fromAi: body?.fromAi === true,
  }).catch(() => {});

  return NextResponse.json({ ok: true, accepted: true });
}
