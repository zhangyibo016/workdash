import { NextResponse } from 'next/server';
import { recordFeedback } from '@/lib/dashboard/board';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

const VERDICTS = new Set(['useful', 'ignore', 'hide', 'reset']);

/**
 * POST /api/dashboard/feedback
 * body: { candidateIds: string[], verdict: 'useful'|'ignore'|'reset', blockId?: string }
 *
 * 「忽略」的候选 24 小时内不再出现；「有用」的候选在后续版面里加权。
 * 反馈只是调整候选规则，不进模型权重，也不需要迁移数据库。
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'bad_json' }, { status: 400, headers: NO_STORE });
  }

  const verdict = String(body?.verdict || '').trim();
  if (!VERDICTS.has(verdict)) {
    return NextResponse.json(
      { ok: false, error: 'bad_verdict' },
      { status: 400, headers: NO_STORE },
    );
  }

  const candidateIds = Array.isArray(body?.candidateIds)
    ? body.candidateIds.map(String).filter(Boolean).slice(0, 20)
    : [];
  if (candidateIds.length === 0) {
    return NextResponse.json(
      { ok: false, error: 'no_candidates' },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const board = await recordFeedback({
      candidateIds,
      verdict,
      blockId: body?.blockId ? String(body.blockId) : null,
    });
    return NextResponse.json({ ok: true, board }, { headers: NO_STORE });
  } catch (error) {
    console.error('[api/dashboard/feedback]', error);
    return NextResponse.json(
      { ok: false, error: String(error?.message || error) },
      { status: 500, headers: NO_STORE },
    );
  }
}
