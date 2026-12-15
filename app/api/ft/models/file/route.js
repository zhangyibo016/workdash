import { NextResponse } from 'next/server';
import { createReadStream, existsSync, statSync } from 'fs';
import { Readable } from 'stream';
import { query } from '@/lib/ft/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const FT = process.env.FT_ROOT || '/ft';

/**
 * GET /api/ft/models/file?model_id=N&type=adapter|merged — 下载训练产物 zip。
 * adapter.zip：LoRA 增量（几 MB，配 PEFT 加载）；merged.zip：合并后完整模型（bf16，可被
 * transformers/vllm/llama.cpp 直接加载）。
 */
export async function GET(request) {
  const sp = new URL(request.url).searchParams;
  const modelId = Number(sp.get('model_id'));
  const type = sp.get('type') === 'merged' ? 'merged' : 'adapter';
  if (!modelId) return NextResponse.json({ error: 'model_id required' }, { status: 400 });
  try {
    const r = await query(
      `SELECT m.name, m.run_id AS "runId" FROM ft_models m WHERE m.id=$1`,
      [modelId],
    );
    if (!r.rowCount) return NextResponse.json({ error: 'model not found' }, { status: 404 });
    const { name, runId } = r.rows[0];
    const file = `${FT}/runs/${runId}/${type}.zip`;
    if (!existsSync(file)) {
      return NextResponse.json(
        { error: type === 'merged' ? '全模型尚未制作：点卡片上「制作全模型」，worker 空闲时生成' : 'adapter.zip 不存在（旧 run 未打包）' },
        { status: 404 },
      );
    }
    const size = statSync(file).size;
    const fname = `${String(name).replace(/[\\/:*?"<>|\s]+/g, '_')}-${type}.zip`;
    const stream = Readable.toWeb(createReadStream(file));
    return new NextResponse(stream, {
      headers: {
        'content-type': 'application/zip',
        'content-length': String(size),
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`,
        'cache-control': 'no-store',
      },
    });
  } catch (error) {
    return NextResponse.json({ error: String(error.message).slice(0, 300) }, { status: 500 });
  }
}
