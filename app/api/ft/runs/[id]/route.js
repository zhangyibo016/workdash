import { NextResponse } from 'next/server';
import { query } from '@/lib/ft/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/ft/runs/[id] — loss 曲线 + 心跳进度。
 * POST /api/ft/runs/[id] {action:'cancel'} — 置 cancelled，worker 下个心跳收敛。
 */
export async function GET(_request, { params }) {
  const { id } = await params;
  try {
    const r = await query(
      `SELECT id, status, base_model AS "baseModel", progress, loss_history AS "lossHistory",
              eval_result AS "evalResult", checkpoint, epochs, dataset_id AS "datasetId"
         FROM ft_runs WHERE id=$1`,
      [id],
    );
    if (!r.rowCount) return NextResponse.json({ error: 'not found' }, { status: 404, headers: NO_STORE });
    return NextResponse.json({ run: r.rows[0] }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}

export async function POST(request, { params }) {
  const { id } = await params;
  try {
    const { action } = await request.json();
    if (action === 'cancel') {
      const r = await query(
        `UPDATE ft_runs SET status='cancelled' WHERE id=$1 AND status IN ('queued','running','crashed')`,
        [id],
      );
      return NextResponse.json({ ok: r.rowCount > 0 }, { headers: NO_STORE });
    }
    return NextResponse.json({ error: `unknown action ${action}` }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500 });
  }
}
