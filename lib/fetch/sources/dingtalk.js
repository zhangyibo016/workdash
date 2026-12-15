/**
 * lib/fetch/sources/dingtalk.js — RETIRED (2026-12-15, 钉钉→GBrain 重构).
 *
 * 钉钉原始消息不再写 vault：Postgres 镜像是唯一全量层；GBrain 只接收
 * services/dingtalk-digest 编译出的每日摘要（digests/dingtalk/*.md，带
 * attention/memory/authority 与证据指针）。capture() 现在直接抛 410。
 * 下方原始实现保留作历史参考（archaeology），不再被调用。
 *
 * Pages are keyed by (conversation × Shanghai day) and titled
 * `钉钉 · <会话名> · <日期>`, with the messages inside in time order. That shape is
 * what the content needs: a page is a retrievable unit in the brain, the Files
 * panel listing shows a conversation's days in order, and a re-capture of an
 * overlapping window — which is exactly what 参与自动抓取 does every interval —
 * merges into the same file instead of piling up near-duplicate pages.
 *
 * Goes live through the same `dws chat message` endpoints the background
 * collector uses (services/dingtalk-bridge/collector.js), rather than reading
 * the Postgres mirror: a capture should work even when the collector service is
 * not running.
 *
 * Time handling comes from dwsTime.js — `createTime` is an Asia/Shanghai
 * wall-clock string and the container is UTC, so parsing it with `new Date()`
 * would shift every timestamp by 8 hours and put messages on the wrong day.
 */

import matter from 'gray-matter';
import { listMarkdownFiles, readNote } from '@/lib/vault';
import {
  formatDwsDate,
  parseDwsTime,
} from '@/services/dingtalk-bridge/dwsTime.js';
import { CaptureError } from '../errors.js';
import { clip, joinParts, shanghaiLabel } from '../render.js';
import { captureLimits } from '../settings.js';
import { firstValue, runDws } from './dws.js';
import {
  downloadImage,
  imageResources,
  mediaIdsIn,
  normalizeMediaText,
  replaceMediaTokens,
} from './media.js';

export const meta = {
  id: 'dingtalk',
  label: '钉钉消息',
  hint: '抓一段时间内的钉钉消息：每个会话每天一张页，消息按时间顺序，图片下载到 media/，重复抓取累积合并',
  dir: 'dingtalk message',
  slow: true,
  auto: true,
  fields: [
    { name: 'hours', label: '回溯小时数', type: 'number', placeholder: '24' },
    {
      name: 'conversation',
      label: '会话标题过滤',
      type: 'text',
      placeholder: '选填，标题包含该词才保留',
    },
    {
      name: 'conversationId',
      label: '指定会话 ID',
      type: 'text',
      placeholder: '选填，openConversationId；填了只抓这一个会话',
    },
  ],
};

// A capture becomes one note, so it has to stay readable: cap how much of the
// window lands in the vault instead of dumping every message.
// One page per conversation per day, so a page is a retrievable unit in the brain
// and a repeated capture (自动抓取 every interval) grows it instead of piling up
// near-duplicates. These are the blast-radius caps for one click: a wide window on
// a chatty account is dozens of conversations, and writing 60 files per button press
// is not what 抓取 means. The most recent ones win.
const MAX_CONVERSATIONS_PER_CAPTURE = 20;
const MAX_DAYS_PER_CONVERSATION = 8;
const MAX_PER_CONVERSATION = 150;
const MAX_CONTENT_CHARS = 600;
// Images are the slow, expensive part of a capture (one HTTP GET or one dws call
// each), so the byte budget in the console is not the only ceiling: 40 per click
// keeps 自动抓取 inside a minute or two even on a day full of screenshots. Lines
// whose image was not fetched keep their original mediaId token, visibly.
const MAX_IMAGES_PER_CAPTURE = 40;

/** dws appends a download hint to media messages; it is noise in a note. */
const MEDIA_NOTICE =
  /\s*注意：如需下载使用dws (?:chat message download-media|drive download)命令下载/g;

function cleanContent(message) {
  const raw = String(firstValue(message, ['content', 'text', 'summary']) ?? '');
  return raw.replace(MEDIA_NOTICE, '').trim();
}

function senderOf(message) {
  return (
    firstValue(message, ['senderName', 'sender', 'senderNick']) ||
    firstValue(message, [
      'senderId',
      'senderStaffId',
      'senderOpenDingTalkId',
    ]) ||
    '未知发送者'
  );
}

function byTimeAscending(a, b) {
  return (
    parseDwsTime(a.createTime).getTime() - parseDwsTime(b.createTime).getTime()
  );
}

/**
 * 通过 dws（脚本/自动回复）发出去的消息不会被当成"本人说的话"。
 *
 * 钉钉在消息上标了 `messageAiSendFlag`（实测值为 "DWS"），手打的消息没有这个字段。
 * 监控自动回复如果不剔除，会被写进知识库并再次被当成"本人原话"喂回模型——
 * 模型就会学自己的口癖（「害」「呗」以及凭空叫「妈」都是这么来的）。
 */
function isAiSent(message) {
  return Boolean(
    firstValue(message, ['messageAiSendFlag', 'aiSendFlag', 'aiSendFlags']),
  );
}

function normalizeWindowHours(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return 24;
  return Math.min(720, Math.max(1, parsed));
}

async function loadGroups({ conversationId, windowHours }) {
  if (conversationId) {
    const result = await runDws([
      'chat',
      'message',
      'list',
      '--conversation-id',
      conversationId,
      '--limit',
      String(MAX_PER_CONVERSATION),
    ]);
    const messages = Array.isArray(result?.result?.messages)
      ? result.result.messages
      : [];
    return [
      {
        title:
          firstValue(messages[0] || {}, ['conversationTitle', 'title']) ||
          conversationId,
        singleChat: true,
        messages,
      },
    ];
  }

  const now = new Date();
  const start = new Date(now.getTime() - windowHours * 3600_000);
  const result = await runDws(
    [
      'chat',
      'message',
      'list-all',
      '--start',
      formatDwsDate(start),
      '--end',
      formatDwsDate(now),
      '--page-all',
      '--page-limit',
      '100',
      '--max-items',
      '0',
      '--page-delay',
      '200',
    ],
    // This call pages the whole window, so it gets a longer floor than a single
    // CLI hit — and the floor is compared against what the console set, not what
    // .env set, otherwise a panel value silently stops applying right here.
    { timeoutMs: Math.max((await captureLimits()).dwsTimeoutMs, 120_000) },
  );

  const list = result?.result?.conversationMessagesList;
  if (!Array.isArray(list)) {
    throw new CaptureError(
      '钉钉没有返回会话列表，请先在主机上确认 dws 已登录（dws auth login）',
      { status: 502 },
    );
  }
  return list;
}

/**
 * Download what the messages reference and rewrite their text into vault-relative
 * image links, so a note in the brain shows the picture instead of a media id that
 * expired hours ago. Mutates the messages dws handed over (they are throwaway
 * within one capture) so buildNotes stays pure.
 *
 * Failure is per image, never per capture: a token that cannot be fetched simply
 * stays in the line, and the page counts how many are still unresolved.
 */
async function attachImages(groups, limits) {
  let budget = MAX_IMAGES_PER_CAPTURE;
  let stored = 0;
  let failed = 0;

  for (const group of groups || []) {
    const groupConversationId = firstValue(group, [
      'openConversationId',
      'conversationId',
    ]);

    for (const message of group?.messages || []) {
      const text = String(message?.content ?? '');
      const ids = mediaIdsIn(text);
      const resources = imageResources(message);
      if (!ids.length && !resources.length) continue;

      const links = [];
      const count = Math.max(ids.length, resources.length);
      for (let index = 0; index < count; index += 1) {
        const resource = resources[index];
        const handle = resource?.resourceId || ids[index];
        if (!handle) continue;
        if (budget <= 0) {
          failed += 1;
          continue;
        }
        budget -= 1;

        try {
          const image = await downloadImage({
            dir: meta.dir,
            resourceId: handle,
            resourceIdType: resource?.resourceIdType || 'mediaId',
            url: resource?.url || '',
            messageId: firstValue(message, ['openMessageId', 'messageId']),
            conversationId:
              firstValue(message, ['openConversationId', 'conversationId']) ||
              groupConversationId,
            maxBytes: limits.fetchMaxBytes,
            timeoutMs: limits.dwsTimeoutMs,
          });
          links.push(`![图片](${image.relPath.slice(`${meta.dir}/`.length)})`);
          if (image.fresh) stored += 1;
        } catch {
          failed += 1;
        }
      }

      // More resources than tokens does happen (an attachment quoted in no
      // bracket at all): the extras go at the end rather than being dropped.
      const trailing =
        links.length > ids.length
          ? ` ${links.slice(ids.length).join(' ')}`
          : '';
      message.content = `${replaceMediaTokens(text, links)}${trailing}`;
    }
  }

  return { stored, failed };
}

/** Render time-ordered message bullets, plus what the retention cap squeezed out. */
function renderMessages(messages, dropped) {
  const lines = messages.map((message) => {
    // A missing createTime must not borrow "now" — parseDwsTime() defaults to
    // Date.now(), which would invent a timestamp the message never had.
    const stamp = message.createTime
      ? shanghaiLabel(message.createTime)
      : '时间未知';
    const content =
      clip(cleanContent(message), MAX_CONTENT_CHARS) || '（无文字内容）';
    return `- \`${stamp}\` **${senderOf(message)}**：${content.replace(/\n+/g, ' ')}`;
  });
  const note = dropped
    ? `\n> 本页只保留最近 ${messages.length} 条，另有 ${dropped} 条更早的消息被挤出。`
    : '';
  return `${lines.join('\n')}${note}\n`;
}

/**
 * Identity of a message for de-duplication. The rendered form is what both the
 * freshly captured message and the copy read back out of an existing page agree
 * on: dws writes second precision while the page stores minute precision, and
 * content is clipped and newline-flattened on the way out — comparing raw fields
 * would re-add every message on the next capture.
 */
function messageKey(message) {
  const stamp = shanghaiLabel(message.createTime) || '时间未知';
  // Media markup is normalised out of the key: the same message legitimately
  // reads as a bare mediaId in one round and as an image link in the next, and
  // two keys would mean the line gets written twice.
  const content = clip(
    normalizeMediaText(cleanContent(message)),
    MAX_CONTENT_CHARS,
  ).replace(/\n+/g, ' ');
  return `${stamp}|${senderOf(message)}|${content}`;
}

const MESSAGE_LINE = /^- `([^`]*)` \*\*([^*]*)\*\*：([\s\S]*)$/;

/**
 * Read our own message bullets back out of a page. Only the shape this module
 * writes is recognised, so a hand-edited bullet is simply not a message (and a
 * re-capture will not resurrect it as one).
 */
export function parseMessageLines(body) {
  const messages = [];
  for (const raw of String(body || '').split('\n')) {
    const match = MESSAGE_LINE.exec(raw.trim());
    if (!match) continue;
    const [, stamp, sender, content] = match;
    messages.push({
      // Anything that is not a timestamp round-trips as "no timestamp", which
      // renders back as 时间未知.
      createTime: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(stamp) ? stamp : '',
      senderName: sender,
      content,
    });
  }
  return messages;
}

/** Merge the page's existing messages with this capture's, newest-first dedupe. */
/** A line whose image we managed to store reads better than one still holding a
 * bare mediaId, so a later round that could not fetch it must not overwrite it. */
function hasStoredImage(message) {
  return String(message?.content || '').includes('![图片](media/');
}

function mergeMessages(stored, batch) {
  const byKey = new Map();
  for (const message of [...stored, ...batch]) {
    const key = messageKey(message);
    const previous = byKey.get(key);
    // The batch copy wins: it is what dws just said, with full precision. The one
    // exception is the image, where the stored line can be the richer one.
    byKey.set(
      key,
      previous && hasStoredImage(previous) && !hasStoredImage(message)
        ? previous
        : message,
    );
  }
  return [...byKey.values()].sort(byTimeAscending);
}

/** Shanghai calendar day of a wall-clock string ('' when there is none). */
function dayOf(value) {
  return shanghaiLabel(value).slice(0, 10);
}

/**
 * Index the pages this source already wrote, keyed by (conversation, day), so a
 * re-capture of an overlapping window merges into the same file instead of
 * spawning a near-duplicate page — which is what makes 参与自动抓取 safe.
 */
export async function pageIndex(dir) {
  const pages = [];
  for (const file of await listMarkdownFiles(dir)) {
    let raw;
    try {
      raw = await readNote(file);
    } catch {
      continue; // one unreadable file must never fail the whole capture
    }
    // gray-matter's parser is the callable itself (matter.parse does not exist),
    // and this call stays outside the try: a broken file is skippable, a broken
    // line of code is not.
    const parsed = matter(raw);
    const data = parsed?.data || {};
    if (data.Source !== 'dingtalk') continue;
    const day = String(data.Day || '').slice(0, 10);
    const who = String(data['Conversation-Id'] || data.Conversation || '');
    if (!day || !who) continue;
    pages.push({
      key: `${who}@@${day}`,
      relativePath: file,
      messages: parseMessageLines(parsed.content),
    });
  }
  return pages;
}

/**
 * Capture a window of DingTalk conversations as pages keyed by
 * (conversation × Shanghai day), titled `钉钉 · <会话名> · <日期>`.
 *
 * That shape is deliberate: one page is a retrievable unit in the brain, the
 * Files panel listing shows a conversation's days in order, and re-capturing an
 * overlapping window (which 自动抓取 does every interval) merges into the same
 * file rather than flooding the vault with near-duplicates.
 *
 * Returns an array: the multi-note shape is part of the adapter contract
 * (lib/fetch/index.js and lib/fetch/store.js both accept one or many).
 */
export async function capture({ hours, conversation, conversationId } = {}) {
  // DEPRECATED (2026-12-15, 钉钉→GBrain 重构): 钉钉原始消息不再写入 vault——
  // Postgres 镜像（services/dingtalk-bridge）是唯一全量层，进入 GBrain 的内容
  // 一律经 services/dingtalk-digest 的注意力索引编译（digests/dingtalk/*.md）。
  // 本函数保留原文以备归档考古，但直接拒绝执行。
  throw new CaptureError(
    '钉钉原始抓取已退役：消息由后台采集器进 Postgres，摘要由 dingtalk-digest 服务编译。如需查看钉钉内容请用 /chat 或等待每日摘要。',
    { status: 410 },
  );
  // eslint-disable-next-line no-unreachable
  const windowHours = normalizeWindowHours(hours);
  const wantedConversation = String(conversationId || '').trim();
  const titleFilter = String(conversation || '').trim();

  const groups = await loadGroups({
    conversationId: wantedConversation,
    windowHours,
  });

  // Images first: this is the part that touches the network per message, and it
  // decides what the note text looks like before anything is merged or paginated.
  const limits = await captureLimits();
  await attachImages(groups || [], limits);

  const pages = await pageIndex(meta.dir);

  return buildNotes(groups || [], {
    windowHours,
    wantedConversation,
    titleFilter,
    capturedAt: new Date(),
    pages,
  });
}

/**
 * Split dws conversation groups into conversation-day pages. Pure — no CLI, no
 * clock, no filesystem — so dingtalk.test.js can pin the shape: the day split,
 * the cumulative merge against `pages` fixtures, the retention caps, and the
 * honest 单聊/群聊 label.
 *
 * @param {Array<object>} groups entries of `result.conversationMessagesList`,
 *   or the single-conversation group the by-id branch builds
 * @param {{windowHours: number, wantedConversation?: string, titleFilter?: string,
 *   capturedAt: Date, pages?: Array<{key: string, relativePath: string,
 *   messages: Array<object>}>}} options `pages` comes from pageIndex()
 * @returns {Array<object>} notes for lib/fetch/store.js to write
 */
export function buildNotes(
  groups,
  {
    windowHours,
    wantedConversation = '',
    titleFilter = '',
    capturedAt,
    pages = [],
  },
) {
  const prepared = [];
  let aiSkippedTotal = 0;
  for (const group of groups || []) {
    const all = (group?.messages || []).slice().sort(byTimeAscending);
    // AI（dws 脚本）发出的消息不进知识库：它们是自动回复，不是本人手打的。
    const messages = all.filter((m) => !isAiSent(m));
    const aiSkipped = all.length - messages.length;
    aiSkippedTotal += aiSkipped;
    if (messages.length === 0) continue;
    const name = firstValue(group, ['title', 'conversationTitle', 'name']);
    if (titleFilter && !String(name || '').includes(titleFilter)) continue;

    const conversationId = firstValue(group, [
      'openConversationId',
      'conversationId',
    ]);
    prepared.push({
      name: name || '未命名会话',
      // Without an id the title is the only stable key; two chats with the same
      // name then share a page, which is why pageIndex() prefers the id.
      who: String(conversationId || name || '未命名会话'),
      conversationId: conversationId || '',
      singleChat: group.singleChat,
      messages,
      aiSkipped,
    });
  }
  if (aiSkippedTotal > 0) {
    console.log(
      `[dingtalk] 跳过 ${aiSkippedTotal} 条 AI 自动回复（messageAiSendFlag），不计入知识库`,
    );
  }

  if (prepared.length === 0) {
    throw new CaptureError(
      titleFilter
        ? `没有匹配「${titleFilter}」的会话，或该范围内没有消息`
        : `最近 ${windowHours} 小时内没有抓到消息`,
      { status: 404 },
    );
  }

  // Newest conversations first: the panel jumps to the first page, and the cap
  // below should cut the stale ones, not the live ones.
  prepared.sort(
    (a, b) =>
      parseDwsTime(
        b.messages[b.messages.length - 1]?.createTime || capturedAt,
      ).getTime() -
      parseDwsTime(
        a.messages[a.messages.length - 1]?.createTime || capturedAt,
      ).getTime(),
  );
  const selected = prepared.slice(0, MAX_CONVERSATIONS_PER_CAPTURE);
  const skippedConversations = prepared.length - selected.length;

  const known = new Map(pages.map((page) => [page.key, page]));
  // dws sometimes lists the same conversation more than once in one response.
  // Grouping by (who, day) and merging the entries is what keeps that from
  // writing several files: an earlier version handed every duplicate its own
  // bucket and store.js then disambiguated the filename, which is exactly how
  // five byte-identical `-2 … -6` pages appeared within 40 ms on 2026-10-17.
  const buckets = new Map();
  for (const group of selected) {
    const byDay = new Map();
    for (const message of group.messages) {
      // A message with no timestamp belongs to the capture day, not to "unknown":
      // a page per day keeps the listing sortable, and 时间未知 stays visible in
      // the line itself.
      const day =
        dayOf(message.createTime) || shanghaiLabel(capturedAt).slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(message);
    }
    // Newest days first (and capped), so the batch reads forward in time from
    // the page that just happened.
    const days = [...byDay.keys()]
      .sort()
      .slice(-MAX_DAYS_PER_CONVERSATION)
      .reverse();
    for (const day of days) {
      const key = `${group.who}@@${day}`;
      const bucket = buckets.get(key);
      if (bucket) {
        // Same conversation, same day, listed twice: one page, union of messages
        // (mergeMessages below dedupes them by key).
        bucket.batch.push(...byDay.get(day));
        bucket.aiSkipped += group.aiSkipped;
        continue;
      }
      buckets.set(key, {
        group,
        day,
        batch: byDay.get(day).slice(),
        existing: known.get(key),
        aiSkipped: group.aiSkipped,
      });
    }
  }
  const bucketList = [...buckets.values()];

  const scopeLabel = wantedConversation
    ? `会话 ${wantedConversation}`
    : `最近 ${windowHours} 小时`;
  const range = joinParts(
    [
      shanghaiLabel(new Date(capturedAt.getTime() - windowHours * 3600_000)),
      '→',
      shanghaiLabel(capturedAt),
    ],
    ' ',
  );

  return bucketList.map(({ group, day, batch, existing, aiSkipped }) => {
    // singleChat is only present on the by-id branch of loadGroups; guessing
    // "单聊" for an unknown group would mislabel a group chat in the brain.
    const kind =
      group.singleChat === false
        ? '群聊'
        : group.singleChat === true
          ? '单聊'
          : '会话';

    const stored = existing?.messages || [];
    const merged = mergeMessages(stored, batch);
    const keep = merged.slice(-MAX_PER_CONVERSATION);
    const added = merged.length - stored.length;

    // The H1 and the frontmatter title are the same string: the indexer and the
    // panel show the frontmatter title, so a diverging H1 reads as a wrong name.
    const title = `钉钉 · ${group.name} · ${day}`;
    const lastLabel =
      shanghaiLabel(keep[keep.length - 1]?.createTime || '') || '';

    const rendered = renderMessages(keep, merged.length - keep.length);
    // Counted out of the rendered text rather than a counter passed in: that way
    // a message whose image could not be fetched shows up as 未取到 instead of
    // quietly having no picture.
    const images = (rendered.match(/!\[图片\]\(media\//g) || []).length;
    const unresolved = (rendered.match(/mediaId=/g) || []).length;

    const note = {
      title,
      dir: meta.dir,
      source: meta.id,
      frontmatter: {
        type: 'source',
        title,
        Source: 'dingtalk',
        Date: day,
        Conversation: group.name,
        'Conversation-Id': group.conversationId,
        Chat: kind,
        Day: day,
        Scope: scopeLabel,
        Window: `${windowHours}h`,
        Messages: keep.length,
        Added: added,
        Images: images,
        'First-Message': shanghaiLabel(keep[0]?.createTime || '') || '',
        'Last-Message': lastLabel,
        Captured: capturedAt.toISOString(),
        tags: ['dingtalk'],
      },
      body: [
        `# ${title}`,
        '',
        `> 来源：dws chat message ${wantedConversation ? 'list' : 'list-all'}｜${kind}：${group.name}｜范围：${scopeLabel}｜${range}`,
        `> 本页 ${keep.length} 条消息，按时间顺序（本次新增 ${added} 条${
          images ? `｜图片 ${images} 张` : ''
        }${unresolved ? `｜${unresolved} 张未取到` : ''}）${
          skippedConversations
            ? `｜同窗还有 ${skippedConversations} 个会话未成页`
            : ''
        }`,
        ...(aiSkipped
          ? [
              `> 另有 ${aiSkipped} 条 AI 自动回复（dws 代发，带 AI 发送标记）未收录——它们不是本人手打的话。`,
            ]
          : []),
        '',
        rendered,
      ].join('\n'),
    };

    // Naming the file means "rewrite this page", which is what makes a repeated
    // capture accumulate instead of pile up. store.js keeps it inside `dir`.
    if (existing?.relativePath) note.relativePath = existing.relativePath;
    return note;
  });
}
