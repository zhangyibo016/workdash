import { query } from '@/lib/dingtalk/db';
import { buildPulseReport } from '@/lib/dingtalkMonitor/pulse';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
/** 页面 8s 轮询、报告却按天为单位变化——算一次缓存 5 分钟足够。 */
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_GROUPS = 60;

/** { key, at, data } — key 含 windowDays，改窗口参数即换缓存条目。 */
let cache = { key: '', at: 0, data: null };

/**
 * GET /api/dingtalk-monitor/pulse?windowDays=7
 * 群聊体温计：全部群聊会话的周报（体温 / 消失的人 / 悬空 @ / 重复问题）。
 * 只读，不写任何表；基线期固定为近窗的 4 倍（7d → 前 28 天）。
 *
 * 时间口径：dingtalk_messages.created_at 是无时区的上海墙钟（见
 * docs/dingtalk-bridge.md Trap 1），这里用 LOCALTIMESTAMP（同样是 naive）
 * 做窗口切分，绝不与 NOW()（timestamptz）混算，避免 8 小时漂移。
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const windowDays = Math.min(Math.max(Number(searchParams.get('windowDays')) || 7, 1), 30);
  const key = String(windowDays);

  if (cache.key === key && Date.now() - cache.at < CACHE_TTL_MS) {
    return Response.json({ ...cache.data, cached: true }, { headers: NO_STORE });
  }

  const baselineDays = windowDays * 4;
  let rows;
  try {
    const result = await query(
      `SELECT c.id AS conversation_id, c.title,
              m.sender_name, m.content, m.created_at
         FROM dingtalk_messages m
         JOIN dingtalk_conversations c ON c.id = m.conversation_id
        WHERE c.type = 'group'
          AND m.created_at >= LOCALTIMESTAMP - make_interval(days => $1::int)
        ORDER BY m.created_at ASC`,
      [baselineDays],
    );
    rows = result.rows;
  } catch (error) {
    console.error('[dingtalk-monitor/pulse] query failed:', error);
    return Response.json(
      { error: '消息数据查询失败，请确认 dingtalk-bridge 在采集' },
      { status: 500, headers: NO_STORE },
    );
  }

  const now = Date.now();
  // node-pg 把 timestamp without time zone 解析成本地时间——容器 TZ=Asia/Shanghai，
  // 所以 getTime() 就是上海墙钟对应的毫秒，直接交给纯计算层。
  const byConversation = new Map();
  for (const row of rows) {
    const cid = row.conversation_id;
    if (!byConversation.has(cid)) {
      byConversation.set(cid, {
        conversationId: cid,
        title: row.title || cid.slice(0, 12),
        messages: [],
      });
    }
    byConversation.get(cid).messages.push({
      sender: row.sender_name || 'Unknown',
      content: row.content || '',
      at: row.created_at instanceof Date ? row.created_at.getTime() : Number(row.created_at),
    });
  }

  const groups = [...byConversation.values()].slice(0, MAX_GROUPS);
  const data = buildPulseReport({ groups, now, windowDays });

  cache = { key, at: Date.now(), data };
  return Response.json(data, { headers: NO_STORE });
}
