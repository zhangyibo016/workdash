/**
 * Shared shape for station-message (站内信) notifications.
 *
 * The platform's own front-end (chunk 267 of the 20260922090917 build) calls
 * `GET /api/messageCenter/page?read=false&pageNo&pageSize` and normalises each
 * row before rendering. The collector stores the normalised form in
 * `~/yungu-data/messages.json`; the UI and the mark-read route both read it from
 * there. Keep this the single definition so the collector's inline copy cannot
 * drift silently (the collector is `.mjs` and cannot import this `.js` file).
 */

export const MESSAGE_TYPE_LABELS = {
  2: '作业有新评论',
  4: '新活动发布',
  5: '待提交提醒',
  11: '行为管理通知',
  19: '需重新提交',
  20: '需修改',
  24: '学习反馈已更新',
};

export function toNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function toBool(value) {
  if (typeof value === 'boolean') return value;
  if (value == null || value === '') return false;
  if (typeof value === 'number') return value !== 0;
  const text = String(value).trim().toLowerCase();
  return text === 'true' || text === '1' || text === 'yes';
}

export function messageTypeLabel(type) {
  const n = toNumber(type);
  if (n == null) return '通知';
  return MESSAGE_TYPE_LABELS[n] || `通知 #${n}`;
}

/**
 * `attribute` is a JSON string on the wire (occasionally already an object in
 * tests). Every message type that matters for us floats a `taskPublishId` in
 * here, which is the only reason the notification can deep-link into a task.
 */
export function parseAttribute(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function cleanText(value) {
  if (value == null) return '';
  return String(value).trim();
}

/**
 * Normalise one raw `/api/messageCenter/page` row. `messageId` is the stable
 * key the read endpoint wants (`POST /api/messageCenter/read { ids: [...] }`),
 * so it is promoted to the top level; everything else is kept for display.
 */
export function normalizeMessage(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const attribute = parseAttribute(raw.attribute);
  const messageId = toNumber(raw.messageId);
  const taskPublishId = attribute?.taskPublishId;
  return {
    id:
      raw.messageId != null
        ? String(raw.messageId)
        : raw.id != null
          ? String(raw.id)
          : `message-${index}`,
    messageId,
    messageType: toNumber(raw.messageType),
    title: cleanText(raw.title),
    content: cleanText(raw.content),
    senderName: cleanText(raw.senderName) || null,
    senderAvatar: raw.senderAvatar ?? null,
    sendTime: cleanText(raw.messageSendTime) || null,
    messageUrl: cleanText(raw.messageUrl) || null,
    // The wire is inconsistent: some builds send `ifRead`, others `read`.
    ifRead: toBool(raw.ifRead ?? raw.read),
    taskPublishId:
      taskPublishId != null && taskPublishId !== ''
        ? String(taskPublishId)
        : null,
    attribute,
  };
}

export function normalizeMessages(list) {
  return (Array.isArray(list) ? list : [])
    .map((raw, index) => normalizeMessage(raw, index))
    .filter(Boolean)
    .filter((message) => message.messageId != null);
}

/**
 * Where clicking a notification should go. Task-linked messages stay in-app;
 * anything else falls back to the platform's own URL, opened out of tree.
 */
export function messageLink(message) {
  if (message?.taskPublishId) {
    return { href: `/yungu/task/${message.taskPublishId}`, external: false };
  }
  if (message?.messageUrl) {
    return { href: message.messageUrl, external: true };
  }
  return null;
}

/** Rows held in a `messages.json` snapshot, tolerant of older shapes. */
export function unreadEntries(snapshot) {
  if (Array.isArray(snapshot?.messages)) return snapshot.messages;
  if (Array.isArray(snapshot?.data)) return snapshot.data;
  return [];
}

/**
 * Badge value. This counts rows we actually hold, not the remote `unreadTotal`,
 * because only held rows can be opened or marked read — a badge larger than the
 * list it opens would be a lie. `unreadTotal` still travels with the snapshot
 * for diagnostics.
 */
export function unreadCount(snapshot) {
  return unreadEntries(snapshot).length;
}

/** Numeric messageIds for the read endpoint, de-duplicated. */
export function messageIds(messages) {
  const seen = new Set();
  const ids = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const id = toNumber(message?.messageId);
    if (id == null || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}
