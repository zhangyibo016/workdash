import { NextResponse } from 'next/server';
import {
  readSnapshot,
  readStatus,
  taskEntries,
  pendingEntries,
} from '@/lib/yungu/snapshots';

export const dynamic = 'force-dynamic';

export async function GET() {
  const snapshot = readSnapshot('tasks.json');
  // 列表只供卡片渲染。taskDescription 是老师写的整段要求原文（单条可到
  // ~70KB HTML），88 条加起来能把响应顶到 ~570KB，而页面里没有任何列表
  // 视图消费它 —— 作业对照和详情页都走 /api/yungu/task/[id] 按需取单条。
  // 在这里剥掉，响应降到 ~130KB。旧版兼容块 data.taskList 已无调用方
  // 读取，一并去掉，不再把同一个数组序列化两遍。
  const strip = ({ taskDescription, ...task }) => task;
  const entries = taskEntries(snapshot).map(strip);
  const pending = pendingEntries(snapshot).map(strip);

  return NextResponse.json(
    {
      entries,
      pending,
      // `total` is what we keep locally after pruning; `remoteTotal` is what
      // Yungu still holds. They differ once settled tasks age out.
      total: snapshot.total ?? entries.length,
      remoteTotal: snapshot.remoteTotal ?? null,
      pruned: snapshot.pruned ?? 0,
      retentionDays: snapshot.retentionDays ?? null,
      counts: snapshot.counts ?? null,
      fetchedAt: snapshot.fetchedAt,
      collectorOk: snapshot.ok,
      status: readStatus(),
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      },
    },
  );
}
