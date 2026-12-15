import { NextResponse } from 'next/server';
import { searchVault } from '@/lib/gbrain/search';

export const dynamic = 'force-dynamic';

/**
 * POST /api/gbrain/knowledge —— dingtalk-monitor 的知识检索适配端点。
 *
 * 监控服务通过 GBRAIN_MONITOR_SEARCH_URL 调用本路由，约定：
 *   请求  { query, limit? }
 *   响应  { results: [{ title, text }] }
 *
 * 内部复用 /api/vault/search 的 gbrain 语义检索（钉钉消息、笔记、听记等
 * 都会同步进 gbrain vault，检索时带一点延迟是正常的）。失败永远返回空
 * results 而不是报错——知识检索只是回复的增强项，不能挡住回复本身。
 */
export async function POST(request) {
  let query = '';
  let limit = 5;
  try {
    const body = await request.json();
    query = String(body?.query || '').trim();
    limit = Math.min(Math.max(Number(body?.limit) || 5, 1), 20);
  } catch {
    // body 解析失败按空 query 处理，直接返回空结果。
  }

  if (!query) {
    return NextResponse.json({ results: [] });
  }

  try {
    const outcome = await searchVault(query, { mode: 'auto', limit });
    const raw = outcome?.results || [];
    return NextResponse.json({
      results: raw.slice(0, limit).map((r) => ({
        title: String(r?.title || r?.path || '').slice(0, 120),
        text: String(r?.snippet || r?.text || '').slice(0, 800),
        updatedAt: r?.updatedAt || null,
      })),
    });
  } catch (error) {
    console.error('gbrain knowledge search failed:', error);
    return NextResponse.json({ results: [] });
  }
}
