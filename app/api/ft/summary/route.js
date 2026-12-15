import { NextResponse } from 'next/server';
import { query } from '@/lib/ft/db';
import { cpus, loadavg, freemem, totalmem } from 'node:os';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

function machineHealth() {
  const cores = cpus().length || 4;
  const load1 = loadavg()[0];
  const ratio = load1 / cores;
  const memFreeMb = Math.round(freemem() / 1048576);
  const memTotalMb = Math.round(totalmem() / 1048576);
  // 门控阈值与 train_worker 对齐（WP11 收紧：开工内存 3200 / 中途内存线 1800 / 节流 1.0× / 暂停 1.5×）
  const level = ratio >= 1.5 || memFreeMb < 1800
    ? 'stress'
    : ratio >= 1.0 || memFreeMb < 3200
      ? 'busy'
      : 'healthy';
  return { cores, load1: +load1.toFixed(2), load_ratio: +ratio.toFixed(2), mem_free_mb: memFreeMb, mem_total_mb: memTotalMb, level };
}

/**
 * GET /api/ft/summary — 面板头部总览 + 内存水位（训练门控透明度）。
 */
export async function GET() {
  try {
    const [tasks, docs, runs, models, servingModel] = await Promise.all([
      query(`SELECT status, count(*)::int AS n FROM ft_tasks GROUP BY status`),
      query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status='passed')::int AS passed FROM ft_docs`),
      query(`SELECT status, count(*)::int AS n FROM ft_runs GROUP BY status`),
      query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE serving)::int AS serving FROM ft_models`),
      query(`SELECT m.id, m.name, m.base_model AS "baseModel", t.topic
               FROM ft_models m LEFT JOIN ft_tasks t ON t.id = m.task_id
              WHERE m.serving ORDER BY m.id DESC LIMIT 1`),
    ]);
    let mem = null;
    try {
      const m = await query(`SELECT 1`); // db ok
      void m;
    } catch { /* ignore */ }
    return NextResponse.json(
      {
        tasks: Object.fromEntries(tasks.rows.map((x) => [x.status, x.n])),
        docs: docs.rows[0],
        runs: Object.fromEntries(runs.rows.map((x) => [x.status, x.n])),
        models: models.rows[0],
        servingModel: servingModel.rowCount ? servingModel.rows[0] : null,
        machine: machineHealth(),
        pipeline: await pipelineCursor(),
      },
      { headers: NO_STORE },
    );
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}

async function pipelineCursor() {
  const r = await query(
    `SELECT id, topic, stage, status FROM ft_tasks
      WHERE status='active' AND stage <> 'done' ORDER BY id LIMIT 1`,
  );
  return r.rowCount ? r.rows[0] : null;
}
