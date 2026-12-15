import { NextResponse } from 'next/server';
import { query } from '@/lib/ft/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/ft/datasets — 数据集列表；?id= 带样例节选。
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const single = searchParams.get('id');
  try {
    if (single) {
      const [ds, samples] = await Promise.all([
        query(
          `SELECT id, task_id AS "taskId", name, mode, sample_count AS "sampleCount",
                  eval_count AS "evalCount", status, created_at AS "createdAt"
             FROM ft_datasets WHERE id=$1`,
          [single],
        ),
        query(
          `SELECT id, kind, is_eval AS "isEval", canary, messages, left(text, 600) AS text, doc_id AS "docId"
             FROM ft_samples WHERE dataset_id=$1 ORDER BY random() LIMIT 24`,
          [single],
        ),
      ]);
      if (!ds.rowCount) return NextResponse.json({ error: 'not found' }, { status: 404, headers: NO_STORE });
      return NextResponse.json(
        { dataset: ds.rows[0], samples: samples.rows.map((s) => ({ ...s, id: Number(s.id) })) },
        { headers: NO_STORE },
      );
    }
    const r = await query(
      `SELECT id, task_id AS "taskId", name, mode, sample_count AS "sampleCount",
              eval_count AS "evalCount", status, created_at AS "createdAt"
         FROM ft_datasets ORDER BY id DESC LIMIT 40`,
    );
    return NextResponse.json({ datasets: r.rows.map((x) => ({ ...x, id: Number(x.id) })) }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}
