/**
 * services/dingtalk-bridge/shared/upsert.js — idempotent Postgres writes for
 * the dingtalk mirror.
 *
 * collector.js and backfill.js used to carry two copies of these functions
 * that had already drifted: the backfill copy dropped the COALESCE title
 * guard and reset last_message_at with NOW() instead of GREATEST(). This
 * module is the canonical behaviour (the collector's), used by both.
 *
 * Timezone invariant: dingtalk_messages.created_at is a naive timestamp in
 * Shanghai wall-clock time. Never compare it to NOW() or a timestamptz
 * literal directly — everything that produces a created_at value must go
 * through dwsTime.js (parseDwsTime) first.
 */

/**
 * @returns {Promise<number>} conversation row id
 */
export async function upsertConversation(client, openConversationId, type, title = null, lastMessageAt = null) {
  const result = await client.query(
    `
    INSERT INTO dingtalk_conversations (open_conversation_id, type, title, last_message_at, updated_at)
    VALUES ($1, $2, $3, COALESCE($4, NOW()), NOW())
    ON CONFLICT (open_conversation_id) DO UPDATE SET
      title = COALESCE(EXCLUDED.title, dingtalk_conversations.title),
      last_message_at = GREATEST(dingtalk_conversations.last_message_at, EXCLUDED.last_message_at),
      updated_at = NOW()
    RETURNING id
  `,
    [openConversationId, type, title, lastMessageAt],
  );
  return result.rows[0].id;
}

/**
 * @returns {Promise<boolean>} true when a new row was inserted
 */
export async function upsertMessage(client, msg, conversationId) {
  const result = await client.query(
    `
    INSERT INTO dingtalk_messages (open_message_id, conversation_id, sender_id, sender_name, sender_open_dingtalk_id, content, message_type, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (open_message_id) DO NOTHING
    RETURNING id
  `,
    [
      msg.openMessageId,
      conversationId,
      msg.senderId,
      msg.senderName,
      msg.senderOpenDingTalkId,
      msg.content,
      msg.messageType,
      msg.createdAt,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}
