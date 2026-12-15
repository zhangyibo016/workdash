import { NextResponse } from 'next/server';
import { query } from '@/lib/ft/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/ft/tasks/[id] — 任务详情：stage 进度 + 日志 + 语料统计。
 */
export async function GET(request, { params }) {
  const { id } = await params;
  try {
    const logLimit = Math.min(500, Math.max(30, Number(new URL(request.url).searchParams.get('logs')) || 120));
    const [task, logs, stats, sampleCounts] = await Promise.all([
      query(`SELECT * FROM ft_tasks WHERE id=$1`, [id]),
      query(
        `SELECT id, stage, level, message, created_at AS "createdAt"
           FROM ft_stage_logs WHERE task_id=$1 ORDER BY id DESC LIMIT ${logLimit}`,
        [id],
      ),
      query(
        `SELECT status, count(*)::int AS n FROM ft_docs WHERE task_id=$1 GROUP BY status`,
        [id],
      ),
      query(
        `SELECT count(*) FILTER (WHERE NOT s.is_eval)::int AS train,
                count(*) FILTER (WHERE s.is_eval)::int AS eval
           FROM ft_samples s JOIN ft_datasets d ON d.id = s.dataset_id WHERE d.task_id=$1`,
        [id],
      ),
    ]);
    if (!task.rowCount) {
      return NextResponse.json({ error: 'task not found' }, { status: 404, headers: NO_STORE });
    }
    const t = task.rows[0];
    return NextResponse.json(
      {
        task: {
          id: Number(t.id),
          topic: t.topic,
          mode: t.mode,
          status: t.status,
          stage: t.stage,
          stageState: t.stage_state,
          params: t.params,
          datasetId: t.dataset_id ? Number(t.dataset_id) : null,
          runId: t.run_id ? Number(t.run_id) : null,
          error: t.error,
          createdAt: t.created_at,
          updatedAt: t.updated_at,
        },
        logs: logs.rows.map((l) => ({ ...l, id: Number(l.id) })),
        docStats: Object.fromEntries(stats.rows.map((s) => [s.status, s.n])),
        samples: sampleCounts.rows[0],
      },
      { headers: NO_STORE },
    );
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}

/**
 * POST /api/ft/tasks/[id] {action} — pause | resume | cancel | retry。
 */
export async function POST(request, { params }) {
  const { id } = await params;
  try {
    const { action } = await request.json();
    let sql = null;
    if (action === 'pause') sql = `UPDATE ft_tasks SET status='paused', updated_at=now() WHERE id=$1 AND status='active'`;
    if (action === 'resume') sql = `UPDATE ft_tasks SET status='active', error=NULL, stage_state=stage_state-'stage_errors', updated_at=now() WHERE id=$1 AND status IN ('paused','failed')`;
    if (action === 'cancel') sql = `UPDATE ft_tasks SET status='cancelled', updated_at=now() WHERE id=$1 AND status IN ('active','paused')`;
    if (action === 'retry') sql = `UPDATE ft_tasks SET status='active', stage='crawl', error=NULL, stage_state=stage_state-'stage_errors', updated_at=now() WHERE id=$1 AND status='failed'`;
    if (action === 'rediscover')
      sql = `UPDATE ft_tasks SET status='active', stage='discover', error=NULL, updated_at=now(),
               stage_state = (stage_state || jsonb_build_object(
                 'rediscover_rounds', COALESCE((stage_state->>'rediscover_rounds')::int, 0) + 1,
                 'last_queries', COALESCE(stage_state->'queries', '[]'::jsonb),
                 'queries', NULL, 'seed_urls_final', NULL, 'discover_queue', NULL, 'discover_cursor', 0
               )) - 'stage_errors'
             WHERE id=$1 AND status IN ('failed', 'paused', 'active')`;
    if (!sql) return NextResponse.json({ error: `unknown action ${action}` }, { status: 400 });
    const r = await query(sql, [id]);
    return NextResponse.json({ ok: r.rowCount > 0 }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500 });
  }
}

/**
 * PATCH /api/ft/tasks/[id] {params} — 专业模式：在线编辑任务参数。
 * agent 每阶段 handler 都重新读 task.params，改动自下一阶段起生效；
 * epochs/lr/lora_r/max_len/base_model 在 run 行创建（build→train）后不再生效。
 */
export async function PATCH(request, { params }) {
  const { id } = await params;
  try {
    const body = await request.json().catch(() => ({}));
    const cur = await query(`SELECT status, params FROM ft_tasks WHERE id=$1`, [id]);
    if (!cur.rowCount) return NextResponse.json({ error: 'task not found' }, { status: 404 });
    if (['done', 'cancelled'].includes(cur.rows[0].status)) {
      return NextResponse.json({ error: '任务已结束，不可修改参数' }, { status: 409 });
    }
    const b = body.params || {};
    const p = cur.rows[0].params || {};
    const next = { ...p };
    if (b.max_docs !== undefined) next.max_docs = Math.min(1000, Math.max(10, Number(b.max_docs) || 300));
    if (b.target_samples !== undefined) next.target_samples = Math.min(2000, Math.max(10, Number(b.target_samples) || 80));
    if (b.quality_min !== undefined) next.quality_min = Math.min(10, Math.max(0, Number(b.quality_min) ?? 7));
    if (b.base_model !== undefined) next.base_model = String(b.base_model).slice(0, 80);
    if (b.epochs !== undefined) next.epochs = Math.min(10, Math.max(1, Number(b.epochs) || 3));
    if (b.lr !== undefined) next.lr = Number(b.lr) || 0.0002;
    if (b.lora_r !== undefined) next.lora_r = Math.min(64, Math.max(4, Number(b.lora_r) || 16));
    if (b.lora_alpha !== undefined) next.lora_alpha = Math.min(128, Math.max(4, Number(b.lora_alpha) || 32));
    if (b.max_len !== undefined) next.max_len = [128, 256, 512, 1024].includes(Number(b.max_len)) ? Number(b.max_len) : 512;
    if (b.eval_ratio !== undefined) next.eval_ratio = Math.min(0.5, Math.max(0.05, Number(b.eval_ratio) || 0.1));
    if (b.judge_n !== undefined) next.judge_n = Math.min(30, Math.max(3, Number(b.judge_n) || 15));
    if (b.depth !== undefined) next.depth = Math.min(3, Math.max(1, Number(b.depth) || 1));
    if (b.llm_cap !== undefined) next.llm_cap = Math.min(6000, Math.max(0, Number(b.llm_cap) || 0));
    if (b.auto_train !== undefined) next.auto_train = b.auto_train !== false;
    if (b.auto_serve !== undefined) next.auto_serve = b.auto_serve !== false;
    if (b.seed_urls !== undefined) {
      next.seed_urls = Array.isArray(b.seed_urls)
        ? b.seed_urls.map((x) => String(x).slice(0, 500)).filter((x) => /^https?:\/\//.test(x)).slice(0, 10)
        : [];
    }
    const r = await query(`UPDATE ft_tasks SET params=$2::jsonb, updated_at=now() WHERE id=$1 RETURNING params`, [id, JSON.stringify(next)]);
    return NextResponse.json({ ok: true, params: r.rows[0].params }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500 });
  }
}
