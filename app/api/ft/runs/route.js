import { NextResponse } from 'next/server';
import { query } from '@/lib/ft/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/ft/runs — 训练任务列表（含最新心跳进度）。
 */
export async function GET() {
  try {
    const r = await query(
      `SELECT id, task_id AS "taskId", dataset_id AS "datasetId", base_model AS "baseModel",
              status, epochs, progress, eval_result AS "evalResult",
              checkpoint, adapter_path AS "adapterPath", error,
              started_at AS "startedAt", finished_at AS "finishedAt", created_at AS "createdAt"
         FROM ft_runs ORDER BY id DESC LIMIT 40`,
    );
    return NextResponse.json(
      { runs: r.rows.map((x) => ({ ...x, id: Number(x.id), taskId: x.taskId ? Number(x.taskId) : null, datasetId: x.datasetId ? Number(x.datasetId) : null })) },
      { headers: NO_STORE },
    );
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}
