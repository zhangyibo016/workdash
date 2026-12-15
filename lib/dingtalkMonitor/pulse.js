/**
 * lib/dingtalkMonitor/pulse.js — 群聊体温计（group-pulse）· 纯计算层。
 *
 * 输入是一个群的消息行（sender/content/时间戳），输出这份周报的四块：
 *   体温总览 / 消失的人 / 悬空 @ / 反复被问的问题。
 * 不碰数据库、不发网络——SQL 采样在 app/api/dingtalk-monitor/pulse 路由里做，
 * 这里保持纯函数，单测不需要库。
 *
 * 两个刻意的约束：
 *  1. 时间一律用「毫秒数」，调用方负责把 Postgres 的 naive timestamp（上海墙钟）
 *     解释成毫秒；这里绝不再做时区换算。
 *  2. 群成员名单 = 这份数据里出现过的 sender。没有全员花名册，所以"消失的人"
 *     只能覆盖发言过的人，@ 也只对发过言的名字做悬空判定。
 */

/** 基线期里发言达到这个条数，才算"有过存在感"、值得报告消失。 */
const VANISH_MIN_BASELINE = 5;
/** 近窗发言 < 基线周均的 30% 视为淡出（0 直接算消失）。 */
const VANISH_RATIO = 0.3;
/** 基线周均低于这个数的小群不做消失判定（一两周说一两句的群没有基线可言）。 */
const VANISH_MIN_BASELINE_WEEKLY = 1;
/** @ 之后多少小时内被 @ 的人出声才算"有人回"。 */
const MENTION_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 疑问簇归并的编辑距离上限（归一化后的 key 之间）。 */
const CLUSTER_EDIT_MAX = 3;
/** 体温档位阈值：近窗计数 / 基线周均。 */
const TIER_FIRE = 1.5;
const TIER_WARM = 0.8;
const TIER_COOL = 0.3;

/**
 * dws 会把媒体消息内联成 `[图片消息](mediaId=…)`、`[文件] name.docx …` 这类
 * 占位文本。它们没有可分析的语义，问题/@ 判定前先剔除。
 */
const MEDIA_PLACEHOLDER_RE = /^\[(图片|文件|视频|语音|音频|声音|名片|链接|附件)[^\]]*\]/;

/**
 * 提取一条消息里的 @ 名字。钉钉把 @ 内联在正文里（`@张三 你看一下`），
 * 名字后通常跟空格或标点。只取 1-32 个"像名字"的字符，调用方再拿群成员
 * 名单做交集——这层只管把候选捞出来。
 */
export function extractMentions(content) {
  const text = String(content || '');
  const out = [];
  const seen = new Set();
  const re = /@([^\s@，。,;；!！?？、~～]{1,32})/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = m[1].replace(/[。,;；!！?？、~～]+$/g, '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** 疑问句启发式：问号收尾、疑问词出现、或吗/呢/么收尾。宁可收紧不误报。 */
const QUESTION_HINT_RE =
  /[?？]\s*[)）」』"']*\s*$|(吗|呢|么)[。！!～~]*$|(怎么|如何|为什么|为啥|什么时候|啥时候|多久|多少|几时|哪个|哪些|什么|谁|能不能|有没有|是不是|可不可以|需不需要|要不要|是否|求(助|教|问))/;

export function isQuestion(content) {
  const text = String(content || '').trim();
  if (!text || MEDIA_PLACEHOLDER_RE.test(text)) return false;
  if (text.length > 200) return false; // 长文不是"提一个问题"
  // DING 转发/带链接的通知不是提问；markdown 标题开头的引用同样跳过。
  if (/dingtalk:\/\//.test(text) || text.startsWith('#')) return false;
  return QUESTION_HINT_RE.test(text);
}

/**
 * 问题归一化成聚类 key：去 @、去标点空白符号、数字变占位（"几点开会"和
 * "几点开 3 点的会"不该撞车，但"周几开会"和"周 3 开会"应归并）。
 */
export function normalizeQuestion(content) {
  let s = String(content || '').toLowerCase();
  s = s.replace(/@[^\s@，。,;；!！?？、~～]+/g, ' ');
  s = s.replace(/(图片|文件|视频|语音|音频|声音|名片|链接|附件)消息?/g, '');
  s = s.replace(/^#+/gm, ''); // markdown 标题/引用残留
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // [文字](链接) 只留文字
  s = s.replace(/[\p{P}\p{S}\p{Zs}]+/gu, '');
  s = s.replace(/\d+/g, '#');
  return s.slice(0, 24);
}

/** 经典 DP 编辑距离，带长度差提前剪枝（只用于短 key，性能无忧）。 */
export function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > CLUSTER_EDIT_MAX) return CLUSTER_EDIT_MAX + 1;
  const prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        diag + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diag = up;
    }
  }
  return prev[b.length];
}

/**
 * 疑问句聚类：贪心，每条问题要么并进代表 key 编辑距离 ≤3 的现有簇，
 * 要么自立新簇。输入按时间升序，保证簇内 firstAt ≤ lastAt。
 */
export function clusterQuestions(items) {
  const clusters = [];
  for (const item of items) {
    const key = item.key || '';
    const hit = clusters.find(
      (c) => c.key === key || editDistance(c.key, key) <= CLUSTER_EDIT_MAX,
    );
    if (hit) {
      hit.count += 1;
      hit.lastAt = Math.max(hit.lastAt, item.at);
      hit.samples.push(item.text);
      hit.askers.push(item.sender);
    } else {
      clusters.push({
        key,
        count: 1,
        firstAt: item.at,
        lastAt: item.at,
        samples: [item.text],
        askers: [item.sender],
      });
    }
  }
  return clusters;
}

function median(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 单群计算。messages 需按 createdAt 升序，元素：
 *   { sender, content, at }（sender 用展示名；at 为毫秒）
 * now 也用毫秒，通常 = 数据拉取时刻。
 */
export function computePulse({ title, messages, now, windowDays = 7 }) {
  const windowMs = windowDays * 24 * 60 * 60 * 1000;
  const baselineMs = windowMs * 4;
  const windowStart = now - windowMs;
  const baselineStart = now - baselineMs - windowMs;

  const recent = messages.filter((m) => m.at >= windowStart);
  const baseline = messages.filter(
    (m) => m.at >= baselineStart && m.at < windowStart,
  );

  // ── 体温总览 ────────────────────────────────────────────────
  const speakers = new Set(recent.map((m) => m.sender));
  // 响应节奏：只统计 30 分钟内的相邻消息间隔，过夜的 8 小时空档没有意义。
  const gaps = [];
  for (let i = 1; i < recent.length; i++) {
    const gap = recent[i].at - recent[i - 1].at;
    if (gap > 0 && gap <= 30 * 60 * 1000) gaps.push(gap / 1000);
  }
  const baselineWeekly = (baseline.length * 7) / (windowDays * 4);
  const ratio = baselineWeekly >= 1 ? recent.length / baselineWeekly : null;
  let tier;
  if (ratio === null) tier = recent.length ? 'new' : 'quiet';
  else if (ratio >= TIER_FIRE) tier = 'fire';
  else if (ratio >= TIER_WARM) tier = 'warm';
  else if (ratio >= TIER_COOL) tier = 'cool';
  else tier = 'ice';

  const temp = {
    count: recent.length,
    speakers: speakers.size,
    perDay: Math.round((recent.length / windowDays) * 10) / 10,
    medianGapSec:
      gaps.length >= 5 ? Math.round(median(gaps)) : null,
    baselineWeekly: Math.round(baselineWeekly * 10) / 10,
    ratio: ratio === null ? null : Math.round(ratio * 100) / 100,
    tier,
  };

  // ── 消失的人 ────────────────────────────────────────────────
  const bySender = (list) => {
    const m = new Map();
    for (const msg of list) {
      const e = m.get(msg.sender) || { count: 0, lastAt: 0 };
      e.count += 1;
      e.lastAt = Math.max(e.lastAt, msg.at);
      m.set(msg.sender, e);
    }
    return m;
  };
  const recentBy = bySender(recent);
  const baselineBy = bySender(baseline);
  const vanishing = [];
  for (const [sender, base] of baselineBy) {
    if (base.count < VANISH_MIN_BASELINE) continue;
    const baseWeekly = (base.count * 7) / (windowDays * 4);
    if (baseWeekly < VANISH_MIN_BASELINE_WEEKLY) continue;
    const cur = recentBy.get(sender);
    const recentCount = cur?.count || 0;
    if (recentCount > 0 && recentCount >= baseWeekly * VANISH_RATIO) continue;
    const lastAt = cur?.lastAt || base.lastAt;
    vanishing.push({
      name: sender,
      baseline: base.count,
      recent: recentCount,
      daysSilent: Math.max(0, Math.floor((now - lastAt) / (24 * 60 * 60 * 1000))),
    });
  }
  vanishing.sort((a, b) => b.baseline - a.baseline);

  // ── 悬空 @ ─────────────────────────────────────────────────
  // 群成员名单 = 全量数据（含基线期）出现过的发言者；从没发过言的人无法追踪回复。
  const memberNames = new Set(messages.map((m) => m.sender));
  // 每个成员的发言时间轴，用于"被 @ 后 24h 内有没有出声"。
  const speakTimes = new Map();
  for (const m of messages) {
    if (!speakTimes.has(m.sender)) speakTimes.set(m.sender, []);
    speakTimes.get(m.sender).push(m.at);
  }
  const dangling = [];
  let unresolvedMentions = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (MEDIA_PLACEHOLDER_RE.test(msg.content)) continue;
    for (const name of extractMentions(msg.content)) {
      if (name === msg.sender) continue;
      if (!memberNames.has(name)) {
        unresolvedMentions += 1;
        continue;
      }
      const times = speakTimes.get(name) || [];
      const replied = times.some(
        (t) => t > msg.at && t - msg.at <= MENTION_REPLY_WINDOW_MS,
      );
      if (!replied) {
        dangling.push({
          by: msg.sender,
          mention: name,
          at: msg.at,
          excerpt: String(msg.content).replace(/\s+/g, ' ').trim().slice(0, 80),
        });
      }
    }
  }
  dangling.sort((a, b) => b.at - a.at);

  // ── 反复被问的问题 ─────────────────────────────────────────
  const questionItems = [];
  for (const msg of recent) {
    if (!isQuestion(msg.content)) continue;
    const key = normalizeQuestion(msg.content);
    if (!key) continue;
    questionItems.push({
      key,
      at: msg.at,
      sender: msg.sender,
      text: String(msg.content).replace(/\s+/g, ' ').trim().slice(0, 80),
    });
  }
  const repeatedQuestions = clusterQuestions(questionItems)
    .filter((c) => c.count >= 2)
    .sort((a, b) => b.count - a.count)
    .map((c) => ({
      count: c.count,
      firstAt: c.firstAt,
      lastAt: c.lastAt,
      askers: [...new Set(c.askers)],
      samples: c.samples.slice(0, 3),
    }));

  return { title, temp, vanishing, danglingMentions: dangling, repeatedQuestions, unresolvedMentions };
}

/** 整份报告的组装（多群）。groups: [{ conversationId, title, messages }]。 */
export function buildPulseReport({ groups, now, windowDays = 7 }) {
  const out = [];
  for (const g of groups) {
    if (!Array.isArray(g.messages) || g.messages.length === 0) continue;
    const pulse = computePulse({
      title: g.title,
      messages: g.messages,
      now,
      windowDays,
    });
    // 彻底死掉的群（近窗零消息且无基线）不值得占版面。
    if (pulse.temp.count === 0 && pulse.temp.baselineWeekly < 1) continue;
    out.push({ conversationId: g.conversationId, ...pulse });
  }
  out.sort((a, b) => b.temp.count - a.temp.count);
  return { generatedAt: now, windowDays, groups: out };
}
