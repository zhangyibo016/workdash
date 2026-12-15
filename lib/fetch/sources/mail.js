/**
 * lib/fetch/sources/mail.js — capture DingTalk mail into one note.
 *
 * Two dws calls are involved: `+search-mail` (KQL → {subject, from, date,
 * messageId}) and `+message` (messageId → body). Search rows carry no body and
 * `date` can come back null, so timestamps are taken from the message detail's
 * `receivedDateTime`.
 *
 * Bodies are fetched one message at a time and capped: each `+message` is a
 * round-trip, and a 100-hit search would otherwise turn a button click into a
 * minutes-long request.
 */

import { CaptureError } from '../errors.js';
import { clip, shanghaiLabel } from '../render.js';
import { runDws } from './dws.js';

export const meta = {
  id: 'mail',
  label: '邮件',
  hint: '按 KQL 搜索邮件，命中邮件的正文会抓成一条笔记',
  dir: 'inbox/mail',
  slow: true,
  auto: true,
  fields: [
    {
      name: 'query',
      label: 'KQL 查询',
      type: 'text',
      placeholder: 'subject:周报 或 from:alice AND date>2026-09-01T00:00:00Z',
      required: true,
    },
    {
      name: 'size',
      label: '最多列几封',
      type: 'number',
      placeholder: '10（1-50）',
    },
    {
      name: 'email',
      label: '邮箱地址',
      type: 'text',
      placeholder: '选填，默认你绑定的第一个邮箱',
    },
  ],
};

const MAX_LISTED = 50;
const MAX_BODIES = 8;
const MAX_BODY_CHARS = 8000;

function clampSize(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return 10;
  return Math.min(MAX_LISTED, Math.max(1, parsed));
}

/** dws reports people as {email, name} or as a "Name <a@b.c>" string. */
function personLabel(person) {
  if (!person) return '';
  if (typeof person === 'string') return person.trim();
  const name = String(person.name || '').trim();
  const email = String(person.email || '').trim();
  if (name && email) return `${name} <${email}>`;
  return email || name;
}

function peopleLabel(list) {
  if (!Array.isArray(list)) return '';
  return list.map(personLabel).filter(Boolean).join(', ');
}

export async function capture({ query, size, email } = {}) {
  const statement = String(query || '').trim();
  if (!statement) throw new CaptureError('请填写 KQL 查询，例如 subject:周报');

  const limit = clampSize(size);
  const mailbox = String(email || '').trim();
  const emailArgs = mailbox ? ['--email', mailbox] : [];

  const searched = await runDws([
    'mail',
    '+search-mail',
    '--query',
    statement,
    '--size',
    String(limit),
    ...emailArgs,
  ]);

  const hits = Array.isArray(searched?.data?.messages)
    ? searched.data.messages
    : [];
  if (hits.length === 0) {
    throw new CaptureError(`没有命中任何邮件：${statement}`, { status: 404 });
  }

  const captured = [];
  const failed = [];
  for (const hit of hits.slice(0, MAX_BODIES)) {
    const id = hit?.messageId;
    if (!id) {
      failed.push(hit?.subject || '(无 ID)');
      continue;
    }
    try {
      const detail = await runDws([
        'mail',
        '+message',
        '--id',
        String(id),
        ...emailArgs,
      ]);
      captured.push(detail?.data?.value || null);
    } catch (error) {
      failed.push(`${hit.subject || id}（${error.message}）`);
    }
  }

  const sections = captured.filter(Boolean).map((message, index) => {
    // Each byline is its own Markdown list item, so they join on newlines:
    // joinParts()'s ' · ' separator would collapse the block onto one line.
    const byline = [
      message.from ? `- 发件人：${personLabel(message.from)}` : '',
      message.toRecipients
        ? `- 收件人：${peopleLabel(message.toRecipients)}`
        : '',
      peopleLabel(message.ccRecipients)
        ? `- 抄送：${peopleLabel(message.ccRecipients)}`
        : '',
      `- 时间：${shanghaiLabel(message.receivedDateTime) || '未知'}`,
      `- 邮件 ID：\`${message.id}\``,
    ]
      .filter(Boolean)
      .join('\n');
    const body = clip(message.markdownBody, MAX_BODY_CHARS);
    return [
      `## ${index + 1}. ${message.subject || '(无主题)'}`,
      '',
      byline,
      '',
      body || '（正文为空）',
    ].join('\n');
  });

  const listedOnly = hits
    .slice(MAX_BODIES)
    .map(
      (hit) =>
        `- ${hit.subject || '(无主题)'}｜${hit.from || '未知发件人'}｜${
          shanghaiLabel(hit.date) || '时间未知'
        }（正文未抓取）`,
    );

  const capturedAt = new Date();
  const body = [
    `# 邮件 · ${statement}`,
    '',
    `> 来源：dws mail +search-mail｜命中 ${hits.length} 封｜已抓取正文 ${sections.length} 封${
      hits.length > MAX_BODIES ? `（每次最多抓 ${MAX_BODIES} 封正文）` : ''
    }`,
    '',
    sections.join('\n\n'),
    listedOnly.length
      ? `## 其余命中（仅列表，未抓正文）\n\n${listedOnly.join('\n')}`
      : '',
    failed.length
      ? `## 抓取失败\n\n${failed.map((item) => `- ${item}`).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    title: `邮件 · ${statement}`,
    dir: meta.dir,
    source: meta.id,
    frontmatter: {
      type: 'source',
      title: `邮件 · ${statement}`,
      Source: 'mail',
      Query: statement,
      Mailbox: mailbox || null,
      Hits: hits.length,
      Captured: capturedAt.toISOString(),
      tags: ['inbox', 'mail'],
    },
    body,
  };
}
