import { NextResponse } from 'next/server';
import { query } from '@/lib/ft/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/ft/metrics?run_id=N — 训练资源监视器：
 * series = 该 run 的采样时序（宿主负载/内存 + 训练进程 CPU/RSS + step/loss/吞吐），
 * alarms = 最近 30 条异常报警（全局）。
 */
export async function GET(request) {
  const runId = Number(new URL(request.url).searchParams.get('run_id')) || null;
  try {
    const [series, alarms] = await Promise.all([
      runId
        ? query(
            `SELECT to_char(ts, 'HH24:MI') AS t, load1, load_ratio, mem_free_mb,
                    cpu_pct, mem_rss_mb, step, loss, tok_s
               FROM (SELECT * FROM ft_metrics WHERE run_id=$1 ORDER BY ts DESC LIMIT 360) x
              ORDER BY ts`,
            [runId],
          )
        : Promise.resolve({ rows: [] }),
      query(
        `SELECT id, task_id AS "taskId", run_id AS "runId", kind, level, message,
                to_char(created_at, 'MM-DD HH24:MI') AS "at"
           FROM ft_alarms ORDER BY id DESC LIMIT 30`,
      ),
    ]);
    return NextResponse.json({ series: series.rows, alarms: alarms.rows }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 200) }, { status: 500, headers: NO_STORE });
  }
}
