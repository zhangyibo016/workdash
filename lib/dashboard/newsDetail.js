/**
 * lib/dashboard/newsDetail.js — 早报新闻条目的按需详情。
 *
 * 用户点早报里某条新闻 → 这里生成一段 AI 整理（结构化、比标题信息量大），
 * 并尽量带上配图（Bing 图片搜索，走代理）和原文链接（只允许引用当日
 * hot-news 简报里真实存在的 URL，防止模型编链接）。
 * 已生成过的（同一 headline）直接读缓存，不再调模型。
 * 配图优先取原文文章自己的头图（og:image —— 必然相关），Bing 关键词搜索只是兜底。
 * 这是用户主动点击触发的调用，不占「编排」的每日 8 次预算。
 */

import crypto from 'node:crypto';
import { completeWithFallback, dashboardModelCandidates } from './llm';
import { externalFetch } from './news';
import { readJson, readText, writeJson } from './store';

const CACHE_FILE = 'digests/news-details.json';
const MAX_CACHE_ENTRIES = 300;
const TIMEOUT_MS = 60000;
const IMAGE_TIMEOUT_MS = 20000;
const MAX_IMAGES = 2;
/** 逐张验证图片可达性的单张超时。 */
const IMAGE_CHECK_TIMEOUT_MS = 6000;

const SYSTEM_PROMPT = [
  '你是一名新闻助理。用户会给一条今天的热点/新闻标题（可能附有当天的资料节选），请用中文做一份 AI 整理。',
  '输出 Markdown，结构如下：',
  '**一句话摘要**',
  '（一句话说清这是什么事）',
  '**背景与细节**',
  '（2~3 段：事情的来龙去脉、涉及的人物/公司/时间、已知的数字与事实）',
  '**为什么受关注**',
  '（1~2 句：这件事为什么上热搜/值得看）',
  '**待确认**',
  '（列出尚不确定、需要查证的信息点；没有就写「暂无」）',
  '',
  '硬性要求：',
  '- 只陈述你比较有把握的事实；不确定的数字、日期、人名、引语宁可不写，绝不编造。',
  '- 最后一行单独输出：IMG_KEY: 一个适合搜配图的中文或英文关键词（2~4 个词，不要标点）。',
  '- 如果资料节选里有与该条目相关的原文链接（URL），可以在正文中提到「相关原文见资料」，但不要自己编 URL。',
].join('\n');

/**
 * @param {{text: string, date?: string|null}} input 新闻条目原文 + 日期（用于读当日 hot-news 简报做资料）
 * @returns {Promise<{key: string, detail: string, links: string[], images: string[], cached: boolean}|{key: string, error: string}>}
 */
export async function getNewsDetail({ text, date = null, link = null } = {}) {
  const headline = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!headline) return { key: '', error: 'empty' };
  const key = crypto.createHash('sha1').update(headline).digest('hex').slice(0, 12);

  const cache = await readJson(CACHE_FILE, {});
  const hit = cache?.[key];
  if (hit?.detail) {
    return { key, detail: hit.detail, links: hit.links || [], images: hit.images || [], cached: true };
  }

  if (dashboardModelCandidates().length === 0) return { key, error: 'no-model' };

  // 当日 hot-news 简报作为资料节选（链接从这里按标题相似度匹配，不靠模型回抄）。
  let reportSlice = '';
  let reportLinks = [];
  if (date) {
    const report = await readText(`news/${date}.md`);
    if (report) {
      reportSlice = report.slice(0, 6000);
      reportLinks = extractReportLinks(headline, report);
    }
  }
  // 早报 RSS 条目自带的原文链接（最可靠的相关性来源）。
  const articleLink = String(link || '').trim().startsWith('http') ? String(link).trim() : '';

  const userPrompt = [
    `新闻标题：${headline}`,
    reportSlice ? `\n当天资料节选（仅作参考与链接来源）：\n${reportSlice}` : '',
  ].join('\n');
  // 跨模型回退：首选（控制台「AI 建议」槽位）失败时自动试其它可用变量，
  // 不再因单个死 key 直接报 model-failed。
  const askModel = async (system) => {
    const { raw } = await completeWithFallback({
      system,
      user: userPrompt,
      maxTokens: 2000,
      temperature: 0.3,
      timeoutMs: TIMEOUT_MS,
    });
    return raw;
  };

  let raw;
  try {
    raw = await askModel(SYSTEM_PROMPT);
    // 网关偶尔会用「抱歉，我无法回答」之类的兜底话术顶替真实输出。
    // 换一种更中立的说法重试一次；两次都被拒就当作失败，不写进缓存。
    if (isRefusal(raw)) {
      console.warn('[dashboard] 新闻详情被网关兜底话术顶替，重试一次');
      raw = await askModel(
        '你是一名中立的新闻编辑。下面是公开报道里的一条新闻标题，请只做客观的事实梳理：'
          + '说清发生了什么、涉及谁、已知的时间与数字。用中文，Markdown，不超过 600 字。'
          + '不确定的事实不要写，绝不编造。最后一行输出 IMG_KEY: 2~4 个词的关键词。',
      );
    }
  } catch (error) {
    console.warn('[dashboard] 新闻详情生成失败:', error?.message || error);
    return { key, error: 'model-failed' };
  }

  let detail = String(raw || '').trim();
  if (!detail) return { key, error: 'empty-detail' };
  if (isRefusal(detail)) {
    console.warn('[dashboard] 新闻详情两次都被网关拒绝:', detail.slice(0, 60));
    return { key, error: 'refused' };
  }

  // 拆出 IMG_KEY 行，其余作为正文。
  let imgKey = '';
  detail = detail
    .split(/\r?\n/)
    .filter((line) => {
      const match = /^IMG_KEY[:：]\s*(.+)$/i.exec(line.trim());
      if (match) {
        imgKey = match[1].trim().slice(0, 40);
        return false;
      }
      return true;
    })
    .join('\n')
    .trim();

  // 链接来自简报标题匹配（见 extractReportLinks）+ RSS 自带的原文链接；模型输出里的 URL 一律不信。
  const links = [...new Set([articleLink, ...reportLinks])].filter(Boolean).slice(0, 3);

  // 配图：原文文章自己的头图（og:image）必然相关，优先；
  // 拿不到再用 Bing 关键词搜索兜底（逐张验证可达性）。
  const images = [];
  if (articleLink) {
    const articleImage = await fetchArticleImage(articleLink);
    if (articleImage) images.push(articleImage);
  }
  if (images.length < MAX_IMAGES && imgKey) {
    for (const img of await fetchImages(imgKey, MAX_IMAGES - images.length)) {
      if (!images.includes(img)) images.push(img);
    }
  }
  detail = detail.slice(0, 2400);

  const next = {
    ...cache,
    [key]: { headline, detail, links, images, at: new Date().toISOString() },
  };
  const keys = Object.keys(next);
  if (keys.length > MAX_CACHE_ENTRIES) {
    for (const oldKey of keys
      .sort((a, b) => String(next[a].at).localeCompare(String(next[b].at)))
      .slice(0, keys.length - MAX_CACHE_ENTRIES)) {
      delete next[oldKey];
    }
  }
  await writeJson(CACHE_FILE, next);
  return { key, detail, links, images, cached: false };
}

/**
 * 网关的兜底话术（「抱歉，您的问题我无法识别。」这类）不是正文——
 * 识别出来就换一种说法重试，仍不行则返回错误、不写缓存，前端给友好提示。
 */
const REFUSAL_RE = /(抱歉|不好意思|对不起)[^。]{0,20}(无法|不能|没有找到)|无法(识别|回答|给到|提供|响应)|不能帮助|没(有)?找到相关/;

export function isRefusal(text) {
  const value = String(text || '').replace(/\s+/g, '');
  if (!value) return true;
  // 正常整理带 **一句话摘要** 等结构，且长度更长；拒答都是很短的一句客套话。
  if (value.includes('**')) return false;
  return value.length < 160 && REFUSAL_RE.test(value);
}

/**
 * 抓原文文章自己的头图：og:image / twitter:image。这是与内容最相关的配图来源。
 * 页面抓不到（超时/没有 meta）就返回空，由 Bing 搜索兜底。
 */
const ARTICLE_IMAGE_TIMEOUT_MS = 12000;

export async function fetchArticleImage(pageUrl) {
  try {
    const response = await externalFetch(pageUrl, {
      timeoutMs: ARTICLE_IMAGE_TIMEOUT_MS,
      headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)', accept: 'text/html' },
    });
    if (!response.ok) return '';
    const html = (await response.text()).slice(0, 200000);
    const patterns = [
      /<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::secure_url)?["']/i,
      /<meta[^>]+name=["']twitter:image(?::src)?["'][^>]+content=["']([^"']+)["']/i,
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(html);
      const image = match?.[1]?.trim();
      if (image && /^https:\/\//i.test(image)) return image.split('?')[0];
    }
    return '';
  } catch (error) {
    console.warn('[dashboard] 原文头图抓取失败:', error?.message || error);
    return '';
  }
}

/**
 * 从 hot-news 简报里按标题相似度找出与该条目相关的原文链接。
 * 简报行格式：`- **标题** — 来源 [链接](url)`。匹配只用词面重合，
 * 拿不到就返回空（宁缺毋滥，不给错链接）。
 */
export function extractReportLinks(itemText, report) {
  const text = String(itemText || '');
  const tokens = new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fff]+/)
      .filter((word) => word.length >= 2),
  );
  if (tokens.size === 0) return [];
  const scored = [];
  for (const raw of String(report || '').split(/\r?\n/)) {
    const match = /\[链接\]\((https?:\/\/[^)\s]+)\)/.exec(raw);
    if (!match) continue;
    const title = raw.replace(/\[链接\]\([^)]*\)/g, '').toLowerCase();
    let hits = 0;
    for (const token of tokens) {
      if (title.includes(token)) hits += 1;
    }
    if (hits >= 2) scored.push({ url: match[1], hits });
  }
  return scored
    .sort((a, b) => b.hits - a.hits)
    .map((entry) => entry.url);
}

/** Bing 图片搜索（走代理），返回前 N 张图 URL；失败返回空数组，不阻塞详情。 */
async function fetchImages(query, count = MAX_IMAGES) {
  try {
    const response = await externalFetch(
      `https://www.bing.com/images/search?q=${encodeURIComponent(query)}&form=HDRSC2&count=${count * 6}`,
      { timeoutMs: IMAGE_TIMEOUT_MS, headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)' } },
    );
    if (!response.ok) return [];
    const html = await response.text();
    const urls = [...html.matchAll(/murl&quot;:&quot;(https?:[^&]+?)&quot;/g)].map((match) => match[1]);
    // 只保留 https 图片，去重去查询串。
    const seen = new Set();
    const candidates = [];
    for (const url of urls) {
      if (!/^https:\/\//.test(url)) continue;
      const base = url.split('?')[0];
      if (seen.has(base)) continue;
      seen.add(base);
      candidates.push(base);
    }
    // 逐张验证可达性：源站超时/防盗链的图浏览器和代理都加载不出来，
    // 只留下服务端确认能中转的（news-image 路由会缓存同一张图）。
    const images = [];
    for (const url of candidates.slice(0, 6)) {
      if (images.length >= count) break;
      try {
        const check = await externalFetch(url, {
          timeoutMs: IMAGE_CHECK_TIMEOUT_MS,
          headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)', accept: 'image/*' },
        });
        const type = (check.headers.get('content-type') || '').split(';')[0];
        const size = (await check.arrayBuffer()).byteLength;
        if (check.ok && /^image\//.test(type) && size > 2000 && size < 5 * 1024 * 1024) {
          images.push(url);
        }
      } catch {
        /* 不可达，试下一张 */
      }
    }
    return images;
  } catch (error) {
    console.warn('[dashboard] 新闻配图抓取失败:', error?.message || error);
    return [];
  }
}
