/**
 * lib/dingtalkMonitor/types.js — 会话类型补全。
 *
 * 监控配置里每个会话只存 id+备注名；是群聊还是单聊存在
 * dingtalk_conversations.type（'group' | 'single'，采集器入库）。监控服务
 * 据此决定拉起哪些消费者（群聊/单聊事件是两条不同的服务端订阅），
 * 所以保存配置时在这里把 type 补齐。
 */

import { query } from '@/lib/dingtalk/db';

/**
 * 给监控配置的会话列表补 type。查不到的会话保持无 type 字段，
 * 服务端遇到未知类型会把两类消费者都拉起来（宁可多收不漏收）。
 * @param {Array<{id: string, [k: string]: unknown}>} groups
 * @returns {Promise<Array>}
 */
export async function attachConversationTypes(groups) {
  if (!Array.isArray(groups) || groups.length === 0) return groups;
  const ids = [...new Set(groups.map((g) => g?.id).filter(Boolean))];
  if (ids.length === 0) return groups;

  const typeById = new Map();
  try {
    const CHUNK = 100;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      const result = await query(
        `SELECT open_conversation_id AS id, type
           FROM dingtalk_conversations
          WHERE open_conversation_id = ANY($1::text[])`,
        [slice],
      );
      for (const row of result.rows) typeById.set(row.id, row.type);
    }
  } catch {
    // 查库失败不阻塞保存：type 缺失时服务端按"两类都收"处理。
    return groups;
  }

  return groups.map((g) => {
    if (!g || typeof g !== 'object') return g;
    const type = typeById.get(g.id);
    if (type !== 'group' && type !== 'single') return g;
    return { ...g, type };
  });
}
