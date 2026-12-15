/**
 * lib/mcp/tools/mail.js — 邮箱只读工具（WorkDash 的 IMAP 镜像）。
 *
 * 数据来自 mail_messages / mail_sync_state（collector 定期从企业邮箱同步）。
 * 只读：标记已读/星标、发信都属于写操作，发信走 workdash_action_prepare 的
 * mail.send 闸门，这里不提供直接改动邮箱的工具。
 */

import { query } from '@/lib/mail/db';
import { mailConfig } from '@/lib/mail/config';
import { ensureBody } from '@/lib/mail/lazy.js';
import { serializeMessage } from '@/lib/mail/serialize';
import { syncFlagsToImap } from '@/lib/mail/imap';
import { defineTool } from './index.js';

const MAX_BODY_CHARS = 20000;
const MAX_THREAD_MESSAGES = 50;

function truncate(value, max = MAX_BODY_CHARS) {
  const text = typeof value === 'string' ? value : '';
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符）`;
}

function compactThread(row) {
  return {
    id: row.id,
    threadKey: row.thread_key,
    subject: row.subject,
    from: { name: row.from_name || '', email: row.from_email || '' },
    to: serializeMessage(row).to,
    date: row.date ? new Date(row.date).toISOString() : null,
    snippet: truncate(row.snippet || '', 300),
    unread: row.unread,
    starred: row.flagged,
    hasAttachments: row.has_attachments,
    messageCount: row.thread_total == null ? 1 : Number(row.thread_total),
    unreadCount: row.thread_unread == null ? (row.unread ? 1 : 0) : Number(row.thread_unread),
  };
}

async function mailSummary() {
  const cfg = mailConfig();
  if (!cfg.account) {
    return { configured: false, error: '邮箱未配置（缺少 MAIL_ACCOUNT）' };
  }
  const [counts, sync] = await Promise.all([
    query(
      `SELECT folder, count(*)::int AS total,
              count(*) FILTER (WHERE unread)::int AS unread
         FROM mail_messages WHERE mailbox = $1 GROUP BY folder ORDER BY folder`,
      [cfg.account],
    ),
    query(
      `SELECT folder, last_sync_at AS "lastSyncAt", last_error AS "lastError"
         FROM mail_sync_state WHERE mailbox = $1 ORDER BY folder`,
      [cfg.account],
    ),
  ]);
  const folders = counts.rows.map((r) => ({
    folder: r.folder,
    total: Number(r.total),
    unread: Number(r.unread),
  }));
  return {
    configured: true,
    account: cfg.account,
    totalUnread: folders
      .filter((f) => f.folder.toUpperCase() === 'INBOX')
      .reduce((n, f) => n + f.unread, 0),
    folders,
    sync: sync.rows,
  };
}

async function listThreads(args) {
  const cfg = mailConfig();
  if (!cfg.account) {
    return { configured: false, error: '邮箱未配置（缺少 MAIL_ACCOUNT）' };
  }

  const q = String(args.q || '').trim();
  const folder = String(args.folder || '').trim();
  const before = args.before ? String(args.before) : '';
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);

  const params = [cfg.account];
  let where = 'WHERE m.mailbox = $1 AND m.date IS NOT NULL';
  if (folder) {
    params.push(folder);
    where += ` AND m.folder = $${params.length}`;
  }
  if (args.unread === true) where += ' AND m.unread';
  if (args.starred === true) where += ' AND m.flagged';
  if (before) {
    params.push(before);
    where += ` AND m.date < $${params.length}::timestamptz`;
  }
  if (q) {
    params.push(`%${q}%`);
    const p = params.length;
    where += ` AND (
      m.subject ILIKE $${p} OR m.from_name ILIKE $${p} OR m.from_email ILIKE $${p}
      OR m.snippet ILIKE $${p} OR m.body_text ILIKE $${p}
    )`;
  }

  const result = await query(
    `WITH latest AS (
       SELECT DISTINCT ON (m.thread_key) m.*
         FROM mail_messages m
         ${where}
       ORDER BY m.thread_key, m.date DESC NULLS LAST, m.uid::bigint DESC
     )
     SELECT l.*,
            (SELECT count(*) FROM mail_messages x
              WHERE x.mailbox = $1 AND x.thread_key = l.thread_key) AS thread_total,
            (SELECT count(*) FROM mail_messages x
              WHERE x.mailbox = $1 AND x.thread_key = l.thread_key AND x.unread) AS thread_unread
       FROM latest l
      ORDER BY l.date DESC NULLS LAST
      LIMIT $${params.length + 1}`,
    [...params, limit + 1],
  );

  const hasMore = result.rows.length > limit;
  const threads = result.rows.slice(0, limit).map(compactThread);
  return {
    configured: true,
    account: cfg.account,
    folder: folder || null,
    query: q || null,
    hasMore,
    nextBefore: hasMore && threads.length ? threads[threads.length - 1].date : null,
    threads,
  };
}

async function readThread(args) {
  const cfg = mailConfig();
  if (!cfg.account) {
    return { configured: false, error: '邮箱未配置（缺少 MAIL_ACCOUNT）' };
  }
  const threadKey = String(args.threadKey || '').trim();
  if (!threadKey) throw new Error('threadKey 必填（从 mail_list_threads 的 threadKey 获取）');

  const markRead = args.markRead === true;
  const { rows } = await query(
    `SELECT * FROM mail_messages
      WHERE mailbox = $1 AND thread_key = $2
      ORDER BY date ASC NULLS LAST, uid::bigint ASC
      LIMIT ${MAX_THREAD_MESSAGES}`,
    [cfg.account, threadKey],
  );
  if (!rows.length) {
    return { configured: true, threadKey, messages: [], error: '该会话不存在或已被清理' };
  }

  const messages = [];
  let completed = 0;
  for (const row of rows) {
    let r = row;
    if (r.body_text == null && r.body_html == null && completed < 10) {
      r = await ensureBody(r);
      completed += 1;
    }
    const serialized = serializeMessage(r, { full: true });
    messages.push({
      ...serialized,
      bodyText: truncate(serialized.bodyText),
      // HTML 只在没有纯文本时给模型看，且必须截断，避免撑爆上下文。
      bodyHtml: serialized.bodyText ? null : truncate(serialized.bodyHtml),
    });
  }

  if (markRead) {
    const unreadRows = rows.filter((row) => row.unread);
    if (unreadRows.length) {
      await query(
        'UPDATE mail_messages SET unread = false, updated_at = now() WHERE id = ANY($1::text[]) AND unread',
        [unreadRows.map((row) => row.id)],
      );
      for (const m of messages) m.unread = false;
      // 镜像回 IMAP，否则 collector 下一次刷 flags 会把未读状态改回来。
      try {
        await syncFlagsToImap(
          unreadRows.map((row) => ({ folder: row.folder, uid: row.uid, unread: false })),
        );
      } catch (error) {
        console.error(`[mail] 已读状态回写 IMAP 失败：${error.message}`);
      }
    }
  }

  return {
    configured: true,
    account: cfg.account,
    threadKey,
    subject: messages[messages.length - 1]?.subject ?? null,
    markedRead: markRead,
    messages,
  };
}

export const mailTools = [
  defineTool({
    name: 'mail_summary',
    description:
      '邮箱概览：账号、各文件夹邮件数与未读数、collector 最近同步时间/错误。排查“读不到邮件”时先调它。只读。',
    inputSchema: { properties: {} },
    handler: mailSummary,
  }),
  defineTool({
    name: 'mail_list_threads',
    description:
      '按会话列出邮件（最新一封代表整个会话）。q 会搜索主题/发件人/正文片段；folder 可指定 INBOX 或「已发送」；unread/starred 过滤；before 取更早的分页。只读。',
    inputSchema: {
      properties: {
        q: { type: 'string', description: '关键词（主题、发件人、正文）' },
        folder: { type: 'string', description: '文件夹，如 INBOX / 已发送' },
        unread: { type: 'boolean', description: '只看未读' },
        starred: { type: 'boolean', description: '只看星标' },
        before: { type: 'string', description: 'ISO 时间，只取该时间之前的邮件' },
        limit: { type: 'number', description: '最多会话数（默认 20，最大 100）' },
      },
    },
    handler: listThreads,
  }),
  defineTool({
    name: 'mail_read_thread',
    description:
      '读取一个邮件会话的全部消息（含正文、收件人、附件元数据）。threadKey 来自 mail_list_threads。markRead=true 时同时标记为已读（会镜像回 IMAP）。',
    inputSchema: {
      required: ['threadKey'],
      properties: {
        threadKey: { type: 'string', description: '会话 key（mail_list_threads 返回）' },
        markRead: { type: 'boolean', description: '是否标记已读（默认 false）' },
      },
    },
    handler: readThread,
  }),
];
