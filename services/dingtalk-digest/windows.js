/**
 * services/dingtalk-digest/windows.js — window discovery & message loading.
 *
 * A window = (conversation, day). Progress is tracked in
 * dingtalk_digest_windows per window (never a global created_at watermark:
 * messages that backfill adds months later must be seen — see plan §窗口状态机).
 *
 * A window is dirty when:
 *   - it has no row yet (never compiled), or
 *   - its status is 'pending'/'partial' (retryable), or
 *   - MAX(messages.ingested_at) > row.compiled_at (new/late-arriving data).
 */

export const CHUNK_SIZE = Math.max(20, parseInt(process.env.DIGEST_CHUNK_SIZE || '150', 10));
export const CHUNK_OVERLAP = Math.max(0, parseInt(process.env.DIGEST_CHUNK_OVERLAP || '10', 10));

/**
 * Dirty windows since the last successful compile of each window.
 * @param {import('pg').Pool} pool
 * @param {string[]} [onlyDays] - when set (YYYY-MM-DD…), restrict to these days
 * @param {{minDay?: string}} [opts] - incremental mode lower bound (history
 *   is the replay's job; without a bound a fresh service would see every
 *   never-compiled historical window as dirty)
 * @returns {Promise<Array<{conversationId, openConversationId, title, convType, day, messageCount, maxIngestedAt, status, compiledAt}>>}
 */
export async function dirtyWindows(pool, onlyDays = [], opts = {}) {
  const minDay = opts.minDay || null;
  const dayFilter = onlyDays.length
    ? 'AND m.created_at::date::text = ANY($1::text[])'
    : minDay
      ? 'AND m.created_at::date::text >= $1::text'
      : '';
  const args = onlyDays.length ? [onlyDays] : minDay ? [minDay] : [];
  const { rows } = await pool.query(
    `
    WITH per_window AS (
      SELECT m.conversation_id,
             m.created_at::date::text AS day,
             COUNT(*) AS message_count,
             MAX(m.ingested_at) AS max_ingested_at
      FROM dingtalk_messages m
      WHERE 1 = 1 ${dayFilter}
      GROUP BY 1, 2
    )
    SELECT w.conversation_id,
           w.day,
           w.message_count,
           w.max_ingested_at,
           s.status,
           s.compiled_at,
           c.open_conversation_id, c.title, c.type AS conv_type
    FROM per_window w
    JOIN dingtalk_conversations c ON c.id = w.conversation_id
    LEFT JOIN dingtalk_digest_windows s ON s.conversation_id = w.conversation_id AND s.day = w.day::date
    WHERE s.id IS NULL
       OR s.status IN ('pending', 'partial')
       OR s.compiled_at IS NULL
       OR w.max_ingested_at > s.compiled_at
    ORDER BY w.day, c.title
  `,
    args,
  );
  return rows.map((r) => ({
    conversationId: r.conversation_id,
    openConversationId: r.open_conversation_id,
    title: r.title,
    convType: r.conv_type,
    day: String(r.day).slice(0, 10), // SQL already returns ::text (Shanghai wall date)
    messageCount: Number(r.message_count),
    maxIngestedAt: r.max_ingested_at,
    status: r.status || null,
    compiledAt: r.compiled_at,
  }));
}

/**
 * All messages of one window, Shanghai wall-clock ordered.
 * `created_at` is a naive Shanghai timestamp; `::date` is the Shanghai day.
 */
export async function windowMessages(pool, conversationId, day) {
  const { rows } = await pool.query(
    `
    SELECT m.open_message_id, m.sender_name, m.sender_open_dingtalk_id,
           m.content, m.message_type, m.created_at, m.recalled
    FROM dingtalk_messages m
    WHERE m.conversation_id = $1 AND m.created_at::date = $2::date
    ORDER BY m.created_at, m.id
  `,
    [conversationId, day],
  );
  return rows;
}

/**
 * Split a window's messages into LLM-sized chunks with tail overlap, so a
 * busy group day never exceeds context (plan §大群分块规则).
 * @returns {Array<Array<object>>}
 */
export function chunkMessages(messages) {
  if (messages.length <= CHUNK_SIZE) return [messages];
  const step = CHUNK_SIZE - CHUNK_OVERLAP;
  const chunks = [];
  for (let i = 0; i < messages.length; i += step) {
    chunks.push(messages.slice(i, i + CHUNK_SIZE));
    if (i + CHUNK_SIZE >= messages.length) break;
  }
  return chunks;
}

/** Render messages into compact LLM-ready text; each line carries its
 * message id so the model can cite it verbatim (evidence pointers, guide §18). */
export function renderMessages(messages) {
  return messages
    .map((m) => {
      const time = m.created_at instanceof Date
        ? m.created_at.toISOString().replace('T', ' ').slice(0, 16)
        : String(m.created_at).slice(0, 16);
      const flag = m.message_type && m.message_type !== 'text' ? ` [${m.message_type}]` : '';
      return `- [${m.open_message_id}] ${time} ${m.sender_name}${flag}: ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 2000)}`;
    })
    .join('\n');
}
