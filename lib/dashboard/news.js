/**
 * lib/dashboard/news.js — 早报用的全球新闻抓取。
 *
 * 早报的定位是「世界发生了什么」，新闻必须来自真实信源而不是模型记忆：
 * 抓「每天60秒读懂世界」的当日新闻列表（国内 + 国际要闻混合），交给模型
 * 整理成早报。容器默认网络不出网，走 gbrain-net 网关上的固定 HTTP 代理。
 *
 * 任何失败（超时/结构不对）都返回 null，早报自动退回「个人事项」版。
 */

import { ProxyAgent, fetch as undiciFetch } from 'undici';

const NEWS_URL = process.env.DASHBOARD_NEWS_URL || 'https://60s.viki.moe/v2/60s';
const NEWS_TIMEOUT_MS = Number(process.env.DASHBOARD_NEWS_TIMEOUT_MS || 12000);
const MAX_ITEMS = Number(process.env.DASHBOARD_NEWS_MAX_ITEMS || 15);

/** 进程内缓存：同一天只抓一次，worker 与 API 读取共享。 */
let memoryCache = null; // { dateStr, date, items, fetchedAt, source }

/**
 * @param {string} dateStr YYYY-MM-DD，用于判断缓存是否过期
 * @returns {Promise<{date: string|null, items: string[], fetchedAt: string, source: string}|null>}
 */
export async function fetchDailyNews(dateStr) {
  if (memoryCache && memoryCache.dateStr === dateStr) {
    return { date: memoryCache.date, items: memoryCache.items, fetchedAt: memoryCache.fetchedAt, source: memoryCache.source };
  }
  const result = await fetchNewsList();
  if (!result || result.items.length === 0) return null;
  memoryCache = { dateStr, ...result };
  return { date: result.date, items: result.items, fetchedAt: result.fetchedAt, source: result.source };
}

async function fetchNewsList() {
  const started = Date.now();
  try {
    const response = await externalFetch(NEWS_URL, { timeoutMs: NEWS_TIMEOUT_MS });
    if (!response.ok) {
      console.warn('[dashboard] 新闻源返回', response.status);
      return null;
    }
    const payload = await response.json();
    const raw = payload?.data?.news;
    if (!Array.isArray(raw)) return null;
    const items = raw
      .map((item) => String(item || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, MAX_ITEMS);
    if (items.length === 0) return null;
    console.log(`[dashboard] 新闻抓取成功：${items.length} 条，${Date.now() - started}ms`);
    return {
      date: typeof payload?.data?.date === 'string' ? payload.data.date : null,
      items,
      fetchedAt: new Date().toISOString(),
      source: NEWS_URL,
    };
  } catch (error) {
    console.warn('[dashboard] 新闻抓取失败:', error?.message || error);
    return null;
  }
}

function proxyAgent() {
  const url = String(
    process.env.DASHBOARD_NEWS_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '',
  ).trim();
  if (!url) return undefined;
  try {
    return new ProxyAgent(url);
  } catch (error) {
    console.warn('[dashboard] 新闻代理不可用:', error?.message || error);
    return undefined;
  }
}

/**
 * 容器默认网络不出网：走 gbrain-net 网关上的固定 HTTP 代理抓外部资源。
 * 代理未配置时退回直连 fetch。新闻详情的配图（Bing 图片搜索）也用它。
 */
export async function externalFetch(url, { timeoutMs = 12000, headers = {} } = {}) {
  const dispatcher = proxyAgent();
  return (dispatcher ? undiciFetch : fetch)(url, {
    ...(dispatcher ? { dispatcher } : {}),
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': 'workdash-dashboard/1.0', ...headers },
  });
}
