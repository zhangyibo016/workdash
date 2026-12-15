/**
 * lib/dashboard/digest.js — 早报的生成与读取。
 *
 * 早报是定时任务：每天到点由 worker 生成一次，落成
 *   .workdash/dashboard/digests/YYYY-MM-DD.json   给首页读
 *   .workdash/dashboard/digests/YYYY-MM-DD.md     留档/可追溯
 * 首页本身不触发生成，避免「打开一次首页就烧一次强模型」。
 */

import { collectFacts } from './facts';
import { buildCandidates } from './candidates';
import { composeDigest } from './llm';
import { fetchDailyNews } from './news';
import { fetchAiNews, aiNewsReport, matchAiLink } from './aiNews';
import crypto from 'node:crypto';
import { readJson, readText, writeJson, writeText } from './store';
import { zonedParts } from './time';

/**
 * 当天的新闻素材：优先用宿主机 cron 抓好的热点简报
 * （Hermes hot-news skill：X 热搜 + YouTube/IG/FB 热点），
 * 没有文件时退回容器内可直连的 60s 新闻 API。
 */
async function loadNewsMaterial(dateStr) {
  // 主体：AI·数码 RSS 直采（TechCrunch AI / The Verge / 36氪，走代理）。
  const aiItems = await fetchAiNews().catch(() => []);
  // X 热搜不走代理：宿主机 cron 跑 hot-news skill 落盘到 vault，这里只读文件。
  // 有 AI 素材时作补充（挑 AI/科技相关的爆点），没有 AI 素材时作兜底主体。
  const hotReport = (await readText(`news/${dateStr}.md`))?.trim() || '';
  if (aiItems.length > 0) {
    return {
      report: aiNewsReport(aiItems),
      items: [],
      source: `AI·数码 RSS（${[...new Set(aiItems.map((item) => item.source))].join('+')}）${hotReport ? '+X热搜' : ''}`,
      aiItems,
      hotReport: hotReport.slice(0, 3000),
    };
  }
  if (hotReport) {
    return { report: hotReport, items: [], source: 'hot-news (host cron)' };
  }
  // 兜底二：60s API。
  const fallback = await fetchDailyNews(dateStr);
  if (fallback) {
    return { report: null, items: fallback.items, source: fallback.source };
  }
  return null;
}

export async function readDigest(dateStr) {
  if (!dateStr) return null;
  const digest = await readJson(`digests/${dateStr}.json`, null);
  if (!digest || typeof digest.markdown !== 'string') return null;
  return digest;
}

/**
 * 生成某一天的早报。
 *
 * 早报的主体是全球早间新闻（真实信源抓取，见 news.js），结尾可以带一两条
 * 当天的个人提醒。新闻抓取失败时自动退回「个人事项」版早报。
 * 失败返回 null（调用方决定是否重试）。
 * @param {{now?: Date, force?: boolean}} [options]
 */
export async function generateDigest({ now = new Date() } = {}) {
  const facts = await collectFacts({ now });
  const z = zonedParts(now, facts.timeZone);
  const { candidates } = buildCandidates(facts, { minCount: 1 });
  const news = await loadNewsMaterial(z.dateStr);

  const markdown = await composeDigest({ candidates, facts, z, news });
  if (!markdown) return null;

  const [year, month, day] = z.dateStr.split('-');
  const title = `${Number(month)}月${Number(day)}日 早报`;
  // 速览条目回填原文链接：按标题词面重合匹配采到的 RSS 条目（宁缺毋滥）。
  const aiItems = Array.isArray(news?.aiItems) ? news.aiItems : [];
  const newsItems = parseDigestNewsItems(markdown).map((item) => {
    const link = aiItems.length > 0 ? matchAiLink(item.text, aiItems) : '';
    return link ? { ...item, link } : item;
  });
  const digest = {
    date: z.dateStr,
    title,
    markdown,
    excerpt: excerptOf(markdown),
    newsItems,
    model: null,
    newsSource: news ? news.source : null,
    generatedAt: new Date().toISOString(),
    timeZone: facts.timeZone,
    weekday: z.weekdayZh,
    year: Number(year),
  };

  await writeJson(`digests/${z.dateStr}.json`, digest);
  await writeText(
    `digests/${z.dateStr}.md`,
    [
      `# ${title}`,
      '',
      `> 生成于 ${digest.generatedAt}（${facts.timeZone}）`,
      '',
      markdown,
      '',
    ].join('\n'),
  );

  return digest;
}

/**
 * 从早报 markdown 里抽出「新闻速览」的编号条目，给前端做成可点击的列表
 * （点击后按需生成详情，见 newsDetail.js）。
 * @returns {Array<{n: number, text: string, key: string}>}
 */
export function parseDigestNewsItems(markdown) {
  const text = String(markdown || '');
  // 早报分了多个分类小节（重磅事件/模型与产品/政策与监管），编号条目散在
  // 各节里：全文扫描（今日提醒之后的个人事项不算新闻）。
  const body = text.split(/\n#{1,3}\s*今日提醒/)[0];
  const items = [];
  let fallbackIndex = 0;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // 模型可能输出编号（1. xxx）或短横线（- xxx）；都接受，编号优先。
    const numbered = /^(\d{1,2})[.、)]\s*(.+)$/.exec(line);
    const bullet = /^[-*+]\s+(.+)$/.exec(line);
    const match = numbered || bullet;
    if (!match) continue;
    const item = match[2].trim();
    if (item.length < 6) continue;
    fallbackIndex += 1;
    items.push({
      n: numbered ? Number(numbered[1]) : fallbackIndex,
      text: item,
      key: crypto.createHash('sha1').update(item).digest('hex').slice(0, 12),
    });
    if (items.length >= 15) break;
  }
  return items;
}

/** 模型输出的 markdown → 一行摘要，给折叠状态的早报块用。 */
export function excerptOf(markdown, max = 140) {  const text = String(markdown || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/[*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}
