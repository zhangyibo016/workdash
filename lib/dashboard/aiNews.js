/**
 * lib/dashboard/aiNews.js — 早报主体的 AI·数码新闻直采。
 *
 * 走 gbrain-net 网关代理抓 AI/科技 RSS（TechCrunch AI、The Verge、36kr），
 * 作为早报的首选素材；hot-news 简报（X 热搜向）降级为兜底。
 * RSS/Atom 都解析，条目带原文链接 —— 早报速览的每一条都可以点原文。
 */

import { externalFetch } from './news';

const FEED_TIMEOUT_MS = 15000;
const MAX_PER_FEED = 12;
const MAX_AGE_HOURS = 48;

export const AI_FEEDS = [
  { name: 'TechCrunch AI', url: 'https://techcrunch.com/category/artificial-intelligence/feed/' },
  { name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' },
  { name: '36氪', url: 'https://36kr.com/feed' },
];

function decodeEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 解析 RSS（<item>）或 Atom（<entry>），返回 [{title, link, at}]。 */
export function parseFeed(xml) {
  const text = String(xml || '');
  const blocks = [...text.matchAll(/<(?:item|entry)[\s>][\s\S]*?<\/(?:item|entry)>/g)].map(
    (match) => match[0],
  );
  const items = [];
  for (const block of blocks) {
    const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/.exec(block)?.[1]);
    if (!title) continue;
    // RSS 的 <link> 是文本，Atom 的 <link href="..."> 是属性。
    const rssLink = decodeEntities(/<link[^>]*>([\s\S]*?)<\/link>/.exec(block)?.[1]);
    const atomLink = /<link[^>]*\shref=["']([^"']+)["']/.exec(block)?.[1];
    const link = /^(https?:\/\/)/.test(rssLink) ? rssLink : atomLink || '';
    const dateRaw =
      /<(?:pubDate|published|updated|dc:date)[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated|dc:date)>/.exec(
        block,
      )?.[1];
    const at = dateRaw ? Date.parse(decodeEntities(dateRaw)) : NaN;
    items.push({
      title: title.slice(0, 200),
      link: link.startsWith('http') ? link : '',
      at: Number.isFinite(at) ? at : null,
    });
  }
  return items;
}

/** token 重合度匹配：早报速览的一条 ↔ 采到的原文（给「原文链接」用）。 */
export function matchAiLink(itemText, aiItems) {
  const tokens = new Set(
    String(itemText || '')
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fff]+/)
      .filter((word) => word.length >= 2),
  );
  if (tokens.size === 0) return '';
  let best = null;
  let bestHits = 0;
  for (const item of aiItems || []) {
    const title = String(item.title || '').toLowerCase();
    let hits = 0;
    for (const token of tokens) {
      if (title.includes(token)) hits += 1;
    }
    if (hits > bestHits && hits >= 2) {
      best = item;
      bestHits = hits;
    }
  }
  return best?.link || '';
}

/**
 * 抓全部 AI·数码源。单个源失败不影响其它源；全失败返回空数组（调用方降级）。
 * @returns {Promise<Array<{title: string, link: string, source: string, at: number|null}>>}
 */
export async function fetchAiNews() {
  const results = await Promise.allSettled(
    AI_FEEDS.map(async (feed) => {
      const response = await externalFetch(feed.url, { timeoutMs: FEED_TIMEOUT_MS });
      if (!response.ok) throw new Error(`${feed.name} HTTP ${response.status}`);
      const xml = await response.text();
      const parsed = parseFeed(xml)
        .filter((item) => {
          if (!item.at) return true; // 没有时间的条目姑且保留
          return Date.now() - item.at <= MAX_AGE_HOURS * 3600 * 1000;
        })
        .slice(0, MAX_PER_FEED);
      return parsed.map((item) => ({ ...item, source: feed.name }));
    }),
  );
  const seen = new Set();
  const items = [];
  for (const result of results) {
    if (result.status !== 'fulfilled') {
      console.warn('[dashboard] AI 新闻源抓取失败:', result.reason?.message || result.reason);
      continue;
    }
    for (const item of result.value) {
      const dedupeKey = item.title.toLowerCase().slice(0, 60);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      items.push(item);
    }
  }
  return items;
}

/** 把采到的条目整理成早报素材文本（和 hot-news 简报同款格式）。 */
export function aiNewsReport(items) {
  return (items || [])
    .map((item) => `- ${item.title} — ${item.source}${item.link ? ` [链接](${item.link})` : ''}`)
    .join('\n');
}
