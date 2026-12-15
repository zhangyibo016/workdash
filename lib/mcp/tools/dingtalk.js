/**
 * lib/mcp/tools/dingtalk.js — 钉钉域只读工具（Postgres 里的消息缓存）。
 * 发送消息走 workdash_action_prepare 的 dingtalk.send 闸门。
 *
 * 消息里内嵌的图片/文件（`mediaId=` / `fileId:` 标记）会被解析成 `media`
 * 数组，并给出 dingtalk_read_attachment 的调用提示；该工具经 dws 下载后用
 * 与云谷附件同一条提取管线读取正文。
 */

import { readFile } from 'node:fs/promises';
import { query } from '@/lib/dingtalk/db';
import { parseMediaSegments } from '@/lib/dingtalk/mediaContent';
import { resolveMediaFile } from '@/lib/dingtalk/media';
import { detectContentType, extensionOf } from '@/lib/yungu/contentType';
import { extractTextFromBuffer } from '@/lib/hermes/extractContent';
import { ocrImage } from '@/lib/hermes/ocr';
import { defineTool } from './index.js';

function badArgs(message) {
  const error = new Error(message);
  error.reason = 'bad_args';
  return error;
}

/** 把 content 里的媒体标记解析出来，附上可直接调用的 readHint。 */
function withMedia(row) {
  const segments = parseMediaSegments(row.content);
  const media = segments
    .filter((seg) => seg.type === 'media' || seg.type === 'file')
    .map((seg) =>
      seg.type === 'file'
        ? {
            kind: 'file',
            name: seg.name,
            resourceId: seg.fileId,
            readHint: `dingtalk_read_attachment({ "messageId": "${row.openMessageId}", "resourceId": "${seg.fileId}", "kind": "file" })`,
          }
        : {
            kind: 'media',
            label: seg.label,
            resourceId: seg.resourceId,
            readHint: `dingtalk_read_attachment({ "messageId": "${row.openMessageId}", "resourceId": "${seg.resourceId}", "kind": "media" })`,
          },
    );
  return media.length ? { ...row, media } : row;
}

async function listConversations(args) {
  const q = (args.q || '').trim();
  const limit = Math.min(Number(args.limit) || 50, 200);

  const params = [];
  let where = '';
  if (q) {
    params.push(`%${q}%`);
    where = `
      WHERE c.title ILIKE $1
         OR EXISTS (
           SELECT 1 FROM dingtalk_messages m
           WHERE m.conversation_id = c.id
             AND (m.content ILIKE $1 OR m.sender_name ILIKE $1)
         )`;
  }
  params.push(limit);

  const result = await query(
    `SELECT c.open_conversation_id AS "openConversationId",
            c.title,
            c.type,
            c.member_count AS "memberCount",
            c.last_message_at AS "lastMessageAt",
            (
              SELECT m.content FROM dingtalk_messages m
              WHERE m.conversation_id = c.id
              ORDER BY m.created_at DESC LIMIT 1
            ) AS "lastMessagePreview",
            (
              SELECT m.sender_name FROM dingtalk_messages m
              WHERE m.conversation_id = c.id
              ORDER BY m.created_at DESC LIMIT 1
            ) AS "lastMessageSender"
     FROM dingtalk_conversations c
     ${where}
     ORDER BY c.last_message_at DESC NULLS LAST
     LIMIT $${params.length}`,
    params,
  );
  return { conversations: result.rows };
}

async function searchMessages(args) {
  const q = (args.q || '').trim();
  if (!q) {
    throw badArgs('缺少搜索关键词 q');
  }
  const limit = Math.min(Number(args.limit) || 30, 100);
  const result = await query(
    `SELECT m.open_message_id AS "openMessageId",
            c.open_conversation_id AS "openConversationId",
            c.title AS "conversationTitle",
            c.type AS "conversationType",
            m.sender_name AS "senderName",
            m.content,
            m.created_at AS "createdAt"
     FROM dingtalk_messages m
     JOIN dingtalk_conversations c ON c.id = m.conversation_id
     WHERE m.content ILIKE $1 OR m.sender_name ILIKE $1
     ORDER BY m.created_at DESC
     LIMIT $2`,
    [`%${q}%`, limit],
  );
  return { results: result.rows.map(withMedia) };
}

async function getMessages(args) {
  const limit = Math.min(Number(args.limit) || 100, 500);
  const params = [args.openConversationId];
  let cursor = '';
  if (args.before) {
    params.push(args.before);
    cursor += ` AND m.created_at < $${params.length}`;
  }
  if (args.after) {
    params.push(args.after);
    cursor += ` AND m.created_at > $${params.length}`;
  }
  params.push(limit);

  const result = await query(
    `SELECT * FROM (
       SELECT m.open_message_id AS "openMessageId",
              m.sender_id AS "senderId",
              m.sender_name AS "senderName",
              m.content,
              m.message_type AS "messageType",
              m.created_at AS "createdAt",
              m.recalled
       FROM dingtalk_messages m
       JOIN dingtalk_conversations c ON c.id = m.conversation_id
       WHERE c.open_conversation_id = $1${cursor}
       ORDER BY m.created_at DESC
       LIMIT $${params.length}
     ) sub
     ORDER BY sub."createdAt" ASC`,
    params,
  );
  return { messages: result.rows.map(withMedia) };
}

async function readAttachment(args) {
  const messageId = String(args?.messageId ?? '').trim();
  const resourceId = String(args?.resourceId ?? '').trim();
  const kind = args?.kind === 'file' ? 'file' : 'media';
  if (!messageId || !resourceId) {
    throw badArgs('缺少 messageId 或 resourceId（来自钉钉消息的 media[].readHint）');
  }

  let resolved;
  try {
    resolved = await resolveMediaFile({ messageId, resourceId, kind });
  } catch (error) {
    const wrapped = new Error(error?.message || '下载钉钉媒体失败');
    wrapped.reason = error?.code || 'fetch_failed';
    throw wrapped;
  }

  const buffer = await readFile(resolved.filePath);
  const ext = extensionOf(resolved.filename);
  const mime = detectContentType(
    buffer.subarray(0, 16),
    ext,
    resolved.contentType,
  );

  const base = {
    messageId,
    resourceId,
    kind,
    name: resolved.filename,
    bytes: buffer.byteLength,
    contentType: mime,
  };

  if (mime.startsWith('image/')) {
    const ocrText = await ocrImage(buffer, { extension: ext });
    const payload = {
      ...base,
      kind: 'image',
      note: '图片附件，已作为图像内容（image block）附在本条消息里，请直接阅读图中内容。',
    };
    if (ocrText) {
      payload.ocrText = ocrText;
      payload.note +=
        ' 若无法直接看图，可用 ocrText 字段里的离线 OCR 文字（可能有识别误差）。';
    }
    return {
      __mcpContent: [
        { type: 'text', text: JSON.stringify(payload, null, 2) },
        {
          type: 'image',
          data: buffer.toString('base64'),
          mimeType: mime,
        },
      ],
    };
  }

  if (mime.startsWith('audio/') || mime.startsWith('video/')) {
    return {
      ...base,
      kind: mime.split('/')[0],
      note: '音视频无法作为文本读取。如需内容，请告知用户手动处理。',
    };
  }

  try {
    const result = await extractTextFromBuffer(buffer, {
      filename: resolved.filename,
      mime,
      extension: ext,
    });
    return {
      ...base,
      kind: result.kind,
      truncated: result.truncated,
      text: result.text,
    };
  } catch (error) {
    if (error?.code === 'unsupported') {
      return { ...base, kind: 'binary', note: error.message };
    }
    throw error;
  }
}

export const dingtalkTools = [
  defineTool({
    name: 'dingtalk_list_conversations',
    description: '列出钉钉会话（按最近消息排序）。q 可选，按会话名或消息内容/发送人过滤。只读。',
    inputSchema: {
      properties: {
        q: { type: 'string', description: '可选过滤关键词' },
        limit: { type: 'number', description: '最多条数（默认 50，最大 200）' },
      },
    },
    handler: listConversations,
  }),
  defineTool({
    name: 'dingtalk_search_messages',
    description:
      '全局搜索钉钉消息内容或发送人，返回消息 + 所属会话。消息里的图片/文件会解析进 media 数组（含读取提示）。只读。',
    inputSchema: {
      properties: {
        q: { type: 'string', description: '搜索关键词' },
        limit: { type: 'number', description: '最多条数（默认 30，最大 100）' },
      },
      required: ['q'],
    },
    handler: searchMessages,
  }),
  defineTool({
    name: 'dingtalk_get_messages',
    description:
      '读取某个会话的消息，旧→新排序。可用 before/after 做游标翻页或增量轮询。' +
      '消息里的图片/文件会解析进 media 数组，可用 dingtalk_read_attachment 读取正文。只读。',
    inputSchema: {
      properties: {
        openConversationId: { type: 'string', description: '会话 openConversationId' },
        before: { type: 'string', description: '只取早于该 ISO 时间戳的消息' },
        after: { type: 'string', description: '只取晚于该 ISO 时间戳的消息' },
        limit: { type: 'number', description: '最多条数（默认 100，最大 500）' },
      },
      required: ['openConversationId'],
    },
    handler: getMessages,
  }),
  defineTool({
    name: 'dingtalk_read_attachment',
    description:
      '读取一条钉钉消息里的图片或文件附件正文。参数取自消息 media[].readHint。' +
      '图片作为图像内容（image block）返回，直接看图；若模型不支持视觉，会同时返回离线 OCR 文本。' +
      'PDF/Office/文本等提取为文本；音视频会说明无法读取。只读。',
    inputSchema: {
      properties: {
        messageId: { type: 'string', description: '消息 openMessageId' },
        resourceId: {
          type: 'string',
          description: 'media 的 resourceId，或 file 的 fileId',
        },
        kind: {
          type: 'string',
          enum: ['media', 'file'],
          description: 'media（图片等）或 file（文件）',
        },
      },
      required: ['messageId', 'resourceId'],
    },
    handler: readAttachment,
  }),
];
