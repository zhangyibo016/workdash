import { NextResponse } from 'next/server';
import { query } from '@/lib/ft/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

const BASE_TIER_NOTE = {
  'SmolLM2-135M-Instruct': '≈3–5 小时 / 80 样本',
  'Qwen2.5-0.5B-Instruct': '≈过夜（15–20 小时）',
  'Qwen3-0.6B': '≈过夜+（18–26 小时）',
  'Qwen2.5-1.5B-Instruct': '≈2–3 天',
};

/**
 * GET /api/ft/tasks — 任务列表（含每任务阶段计数）。
 */
export async function GET() {
  try {
    const r = await query(
      `SELECT t.*,
              (SELECT count(*)::int FROM ft_docs d WHERE d.task_id=t.id AND d.status='passed') AS passed_docs,
              (SELECT count(*)::int FROM ft_docs d WHERE d.task_id=t.id) AS all_docs,
              (SELECT count(*)::int FROM ft_samples s WHERE s.dataset_id=t.dataset_id) AS sample_count,
              (SELECT COALESCE(jsonb_object_agg(status, n), '{}'::jsonb) FROM (SELECT status, count(*)::int AS n FROM ft_docs WHERE task_id=t.id GROUP BY status) x) AS doc_stats
         FROM ft_tasks t ORDER BY t.id DESC LIMIT 60`,
    );
    const tasks = r.rows.map((t) => ({
      id: Number(t.id),
      topic: t.topic,
      mode: t.mode,
      status: t.status,
      stage: t.stage,
      stageState: t.stage_state,
      params: t.params,
      datasetId: t.dataset_id ? Number(t.dataset_id) : null,
      runId: t.run_id ? Number(t.run_id) : null,
      modelId: t.model_id ? Number(t.model_id) : null,
      error: t.error,
      passedDocs: t.passed_docs,
      allDocs: t.all_docs,
      sampleCount: t.sample_count,
      docStats: t.doc_stats || {},
      createdAt: t.created_at,
      updatedAt: t.updated_at,
    }));
    return NextResponse.json({ tasks, tierNotes: BASE_TIER_NOTE }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}

/**
 * POST /api/ft/tasks {topic, mode?, params?} — 新建「类」，之后全自动。
 */
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const topic = String(body.topic || '').trim();
    if (topic.length < 2) {
      return NextResponse.json({ error: '请填写「类」描述（topic）' }, { status: 400 });
    }
    const mode = ['sft', 'cpt', 'hybrid'].includes(body.mode) ? body.mode : 'sft';
    const params = {
      max_docs: Math.min(1000, Math.max(10, Number(body.params?.max_docs) || 300)),
      target_samples: Math.min(2000, Math.max(10, Number(body.params?.target_samples) || 80)),
      quality_min: Math.min(10, Math.max(0, Number(body.params?.quality_min) ?? 7)),
      base_model: String(body.params?.base_model || 'Qwen2.5-0.5B-Instruct').slice(0, 80),
      epochs: Math.min(10, Math.max(1, Number(body.params?.epochs) || 3)),
      lr: Number(body.params?.lr) || 0.0002,
      lora_r: Math.min(64, Math.max(4, Number(body.params?.lora_r) || 16)),
      lora_alpha: Number(body.params?.lora_alpha) || 32,
      auto_train: body.params?.auto_train !== false,
      auto_serve: body.params?.auto_serve !== false,
      max_len: [128, 256, 512, 1024].includes(Number(body.params?.max_len)) ? Number(body.params.max_len) : 512,
      eval_ratio: Math.min(0.5, Math.max(0.05, Number(body.params?.eval_ratio) || 0.1)),
      judge_n: Math.min(30, Math.max(3, Number(body.params?.judge_n) || 15)),
      depth: Math.min(3, Math.max(1, Number(body.params?.depth) || 1)),
      llm_cap: Math.min(6000, Math.max(0, Number(body.params?.llm_cap) || 0)),
      seed_urls: Array.isArray(body.params?.seed_urls)
        ? body.params.seed_urls.map((x) => String(x).slice(0, 500)).filter((x) => /^https?:\/\//.test(x)).slice(0, 10)
        : [],
    };
    const r = await query(
      `INSERT INTO ft_tasks (topic, mode, params, stage) VALUES ($1,$2,$3::jsonb,'queued') RETURNING id`,
      [topic.slice(0, 200), mode, JSON.stringify(params)],
    );
    return NextResponse.json({ ok: true, id: Number(r.rows[0].id) }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500 });
  }
}
