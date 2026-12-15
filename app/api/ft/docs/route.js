import { NextResponse } from 'next/server';
import { query } from '@/lib/ft/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/ft/docs?task_id=&status=&q=&limit=&offset= — 语料浏览（只读，无审核动作）。
 * 列表不带正文，单条 ?id= 返回 md 节选。
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const taskId = searchParams.get('task_id');
  const status = searchParams.get('status');
  const q = searchParams.get('q');
  const single = searchParams.get('id');
  const limit = Math.min(200, Math.max(1, Number(searchParams.get('limit')) || 50));
  const offset = Math.max(0, Number(searchParams.get('offset')) || 0);
  try {
    if (single) {
      const r = await query(
        `SELECT id, url, domain, title, status, quality_score AS "qualityScore",
                drop_reason AS "dropReason", char_count AS "charCount", source,
                left(md_text, 12000) AS "mdPreview"
           FROM ft_docs WHERE id=$1`,
        [single],
      );
      if (!r.rowCount) return NextResponse.json({ error: 'not found' }, { status: 404, headers: NO_STORE });
      return NextResponse.json({ doc: { ...r.rows[0], id: Number(r.rows[0].id) } }, { headers: NO_STORE });
    }
    const where = [];
    const args = [];
    if (taskId) { args.push(taskId); where.push(`task_id=$${args.length}`); }
    if (status) { args.push(status); where.push(`status=$${args.length}`); }
    if (q) { args.push(`%${q}%`); where.push(`(title ILIKE $${args.length} OR url ILIKE $${args.length})`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    args.push(limit, offset);
    const [rows, total] = await Promise.all([
      query(
        `SELECT id, task_id AS "taskId", url, domain, title, source, status,
                quality_score AS "qualityScore", drop_reason AS "dropReason",
                char_count AS "charCount", updated_at AS "updatedAt"
           FROM ft_docs ${clause} ORDER BY id DESC LIMIT $${args.length - 1} OFFSET $${args.length}`,
        args,
      ),
      query(`SELECT count(*)::int AS n FROM ft_docs ${clause}`, args.slice(0, args.length - 2)),
    ]);
    return NextResponse.json(
      { docs: rows.rows.map((d) => ({ ...d, id: Number(d.id), taskId: d.taskId ? Number(d.taskId) : null })), total: total.rows[0].n },
      { headers: NO_STORE },
    );
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500, headers: NO_STORE });
  }
}
