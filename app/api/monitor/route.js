/**
 * GET /api/monitor — 服务器资源快照 + 历史序列。
 *
 *   ?window=300|3600|21600|all   历史窗口（秒），默认 300，最长不超过保留历史
 *   ?snapshot=1                  只要当前快照，省掉序列
 *
 * CPU / 内存 / 磁盘容量与吞吐均为宿主机全局数据（见 lib/monitor/systemMetrics.js
 * 顶部注释）；进程 Top 列表受容器 PID 隔离限制，meta.scope / processes.scope
 * 标明口径。
 */

import { NextResponse } from 'next/server';
import { getMeta, getSnapshot, getSeries } from '@/lib/monitor/systemMetrics.js';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  try {
    const url = new URL(request.url);
    const meta = getMeta();
    const snapshot = await getSnapshot();

    let series = [];
    if (url.searchParams.get('snapshot') !== '1') {
      const raw = (url.searchParams.get('window') || '300').trim();
      const historySec = Math.ceil(meta.historyMs / 1000);
      const n = raw === 'all' ? historySec : Number(raw);
      const windowSec = Number.isFinite(n) && n > 0 ? Math.min(n, historySec) : 300;
      series = getSeries(windowSec);
    }

    return NextResponse.json({
      ok: true,
      generatedAt: Date.now(),
      meta,
      snapshot,
      series,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: 'collect_failed', message: String(err?.message || err) },
      { status: 500 },
    );
  }
}
