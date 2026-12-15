import { NextResponse } from 'next/server';
import { existsSync } from 'fs';
import { query } from '@/lib/ft/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };
const FT = process.env.FT_ROOT || '/ft';

/**
 * GET /api/ft/models — 模型仓（run 产物 + judge + serving 状态 + serve 健康 + 下载产物可用性）。
 */
export async function GET() {
  try {
    const r = await query(
      `SELECT m.id, m.run_id AS "runId", m.task_id AS "taskId", m.name,
              m.base_model AS "baseModel", m.adapter_path AS "adapterPath",
              m.judge, m.serving,
              ru.eval_result AS "evalResult", ru.status AS runStatus,
              ru.progress->>'merged' AS "mergedStatus",
              (ru.progress->>'merge_request') IS NOT NULL AS "mergeRequested",
              t.topic
         FROM ft_models m
         JOIN ft_runs ru ON ru.id = m.run_id
         LEFT JOIN ft_tasks t ON t.id = m.task_id
        ORDER BY m.id DESC LIMIT 40`,
    );
    let serve = null;
    try {
      const res = await fetch(`${process.env.FT_SERVE_URL || 'http://ft-serve:3010'}/v1/models`, {
        signal: AbortSignal.timeout(2500),
        cache: 'no-store',
      });
      if (res.ok) {
        const j = await res.json();
        serve = j.data?.[0] || null;
      }
    } catch { /* serve 未起 */ }
    return NextResponse.json(
      {
        models: r.rows.map((m) => ({
          ...m,
          id: Number(m.id),
          runId: Number(m.runId),
          taskId: m.taskId ? Number(m.taskId) : null,
          files: {
            adapter: existsSync(`${FT}/runs/${m.runId}/adapter.zip`),
            merged: existsSync(`${FT}/runs/${m.runId}/merged.zip`),
          },
        })),
        serve,
      },
      { headers: NO_STORE },
    );
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}

/**
 * POST /api/ft/models {action:'serve'|'unserve'|'delete', model_id}
 * serve 唯一性由 partial unique index 兜底，这里先手动摘旧。
 */
export async function POST(request) {
  try {
    const body = await request.json();
    const id = Number(body.model_id);
    if (!id) return NextResponse.json({ error: 'model_id required' }, { status: 400 });
    if (body.action === 'serve') {
      await query(`UPDATE ft_models SET serving=false`);
      const r = await query(`UPDATE ft_models SET serving=true WHERE id=$1`, [id]);
      return NextResponse.json({ ok: r.rowCount > 0 }, { headers: NO_STORE });
    }
    if (body.action === 'unserve') {
      const r = await query(`UPDATE ft_models SET serving=false WHERE id=$1`, [id]);
      return NextResponse.json({ ok: r.rowCount > 0 }, { headers: NO_STORE });
    }
    if (body.action === 'merge') {
      const r = await query(
        `UPDATE ft_runs SET progress = jsonb_set(progress, '{merge_request}', to_jsonb(now()::text))
          WHERE id = (SELECT run_id FROM ft_models WHERE id=$1)
            AND COALESCE(progress->>'merged','') NOT IN ('done')`,
        [id],
      );
      return NextResponse.json({ ok: r.rowCount > 0, note: 'ft-train 空闲时自动合并（同样受机器门控），完成后本卡片出现下载按钮' }, { headers: NO_STORE });
    }
    if (body.action === 'delete') {
      const r = await query(`DELETE FROM ft_models WHERE id=$1 RETURNING adapter_path AS "adapterPath"`, [id]);
      return NextResponse.json({ ok: r.rowCount > 0, note: 'DB 行已删；adapter 目录保留在 runs/ 下' }, { headers: NO_STORE });
    }
    return NextResponse.json({ error: `unknown action ${body.action}` }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500 });
  }
}
