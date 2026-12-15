/**
 * lib/dashboard/candidates.js — 候选池（纯函数，不碰网络/数据库）。
 *
 * 建议栏的内容不按「栏目」划分，而是从一个统一的候选池里挑：
 * 每条候选 = 一件可能值得现在动手的事，自带已经算好的事实（标题、时间、
 * 链接）和一个确定性的价值分。
 *
 * 这样分层有两个好处：
 *  1. 模型只负责「挑哪几条、怎么排、怎么说」，数字/时间/链接永远来自这里，
 *     不可能被模型编出来。
 *  2. 没有模型时，同一份候选池可以直接渲染成版面 —— 降级不是另一套逻辑。
 *
 * 「数量不够就放宽要求」也在这里：严格阈值筛完不足 minCount，就自动降档
 * 把低优先级候选（未读邮件、活跃群、用量概览…）补进来。
 */

import { isoFromZoned } from './time.js';

const SCORE = {
  yunguOverdue: 96,
  yunguDueToday: 86,
  yunguDueTomorrow: 70,
  classSoon: 88,
  classCurrent: 62,
  taskOverdue: 90,
  taskDueToday: 80,
  classTomorrow: 46,
  promiseOverdue: 94,
  promiseDueSoon: 82,
  dingtalkMention: 87,
  dingtalkQuestion: 74,
  dingtalkActionable: 66,
  budgetDailyOver: 79,
  budgetMonthly: 68,
  budgetDailyWarn: 60,
  pipelineFailed: 66,
  mailUnread: 48,
  yunguUnread: 44,
  stateOverview: 18,
  activeGroup: 22,
};

/**
 * 钉钉只挑值得看的消息：@我、提问、能提取出待办的、日程建议、
 * 或明确标记重要的（重要/紧急/通知/务必）。闲聊和机器人输出不进候选池。
 */
const TODO_RE = /(待办|需要你|麻烦你|记得|别忘了|尽快|今天之内|明天之前|deadline|提交|上交|交一下|填一下|回我|回复我|确认一下|签字|审批)/;
const SCHEDULE_RE = /(今天|明天|后天|周一|周二|周三|周四|周五|周六|周日|周[一二三四五六日]|\d{1,2}[日号]|\d{1,2}[:：]\d{2}|\d{1,2}\s*点|上午|下午|晚上|中午|会议|开会|日程|日程表|面试|答辩|展示|汇报|截止)/;
const IMPORTANT_RE = /(重要|紧急|通知|务必|全体|注意|请查收|请查看)/;
/** 机器人把模型思考过程直接发进群的内容是噪音。 */
const JUNK_RE = /here'?s a thinking process|^1\.\s*analyze\s|<\|?thinking\|?>|思考过程如下/i;

export function isActionableDingtalk(content) {
  const text = String(content || '');
  if (!text.trim()) return false;
  return TODO_RE.test(text) || SCHEDULE_RE.test(text) || IMPORTANT_RE.test(text);
}

/** 拉黑的发送者（默认 DeepSeek 机器人），逗号分隔，可用 env 覆盖。 */
function blockedSenders() {
  return String(process.env.DASHBOARD_DINGTALK_BLOCK_SENDERS || 'DeepSeek')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

export function isJunkDingtalk(senderName, content) {
  const sender = String(senderName || '');
  if (blockedSenders().some((name) => sender.includes(name))) return true;
  return JUNK_RE.test(String(content || ''));
}

/** 严格档：低于这个分的候选只有「数量不够」时才补进来。 */
export const STRICT_MIN_SCORE = 40;
/** 放宽档：足以让面板有 3~5 条可看的内容，但不至于把噪音全放进来。 */
export const RELAXED_MIN_SCORE = 12;

function clampScore(value) {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function plural(n, unit) {
  return `${n} ${unit}`;
}

/**
 * @param {object} facts  collectFacts() 的返回值
 * @param {object} [options]
 * @param {number} [options.minCount]      低于这个数量就放宽阈值
 * @param {number} [options.maxCount]      候选池上限（送给模型的规模）
 * @param {Set<string>} [options.suppressed] 用户点过「忽略」的候选 id
 * @param {Record<string, number>} [options.boosts] 用户点过「有用」的候选加分
 * @returns {{candidates: Array<object>, relaxed: boolean, dropped: number}}
 */
export function buildCandidates(facts, options = {}) {
  const minCount = Number.isFinite(options.minCount) ? options.minCount : 3;
  const maxCount = Number.isFinite(options.maxCount) ? options.maxCount : 20;
  const suppressed = options.suppressed instanceof Set ? options.suppressed : new Set();
  const boosts = options.boosts && typeof options.boosts === 'object' ? options.boosts : {};

  const strict = collect(facts, { relaxed: false });
  let relaxed = false;
  let list = strict;
  if (strict.length < minCount) {
    relaxed = true;
    list = collect(facts, { relaxed: true });
  }

  const seen = new Set();
  const candidates = [];
  for (const candidate of list) {
    if (!candidate?.id || seen.has(candidate.id)) continue;
    if (suppressed.has(candidate.id)) continue;
    seen.add(candidate.id);
    const boost = Number(boosts[candidate.id] || 0);
    candidates.push({
      ...candidate,
      score: clampScore(candidate.score + boost),
    });
  }

  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const kept = diversify(candidates, maxCount);
  return { candidates: kept, relaxed, dropped: candidates.length - kept.length };
}

/**
 * 候选池不能只由单一来源刷屏（14 份待交作业会把钉钉/待办全挤掉）。
 * 先保每类的前 3 条，再按分数补齐 —— 既有覆盖度，又不丢最要紧的。
 */
function diversify(sorted, maxCount) {
  const PER_KIND_SEED = 3;
  const seed = [];
  const counts = new Map();
  for (const candidate of sorted) {
    if (seed.length >= maxCount) break;
    const used = counts.get(candidate.kind) || 0;
    if (used >= PER_KIND_SEED) continue;
    counts.set(candidate.kind, used + 1);
    seed.push(candidate);
  }
  const seedIds = new Set(seed.map((candidate) => candidate.id));
  const rest = sorted.filter((candidate) => !seedIds.has(candidate.id));
  return [...seed, ...rest]
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, maxCount);
}

function collect(facts, { relaxed }) {
  const out = [];
  const push = (candidate) => {
    if (!candidate) return;
    if (!relaxed && candidate.score < STRICT_MIN_SCORE) return;
    if (relaxed && candidate.score < RELAXED_MIN_SCORE) return;
    out.push(candidate);
  };

  collectYungu(facts, push, { relaxed });
  collectClasses(facts, push, { relaxed });
  collectTasks(facts, push, { relaxed });
  collectPromises(facts, push, { relaxed });
  collectDingTalk(facts, push, { relaxed });
  collectBudget(facts, push, { relaxed });
  collectGitlab(facts, push);
  collectMail(facts, push, { relaxed });
  if (relaxed) collectOverview(facts, push);

  return out;
}

// ─────────────────────────── 云谷：待交作业 ───────────────────────────

function collectYungu(facts, push, { relaxed }) {
  const yungu = facts?.yungu;
  if (!yungu?.ok) return;
  for (const item of yungu.pending || []) {
    const days = Number.isFinite(item.days) ? item.days : null;
    const overdue = days != null && days < 0;
    const dueToday = days === 0;
    const dueTomorrow = days === 1;
    let score = 0;
    if (overdue) score = SCORE.yunguOverdue + Math.min(6, Math.abs(days));
    else if (dueToday) score = SCORE.yunguDueToday;
    else if (dueTomorrow) score = SCORE.yunguDueTomorrow;
    else score = dueDaysScore(days);

    if (!relaxed && score < STRICT_MIN_SCORE) continue;
    push({
      id: `yungu:${item.id}`,
      kind: 'yungu',
      score,
      tone: overdue ? 'warn' : dueToday ? 'warn' : 'info',
      title: item.title,
      detail: [
        item.course || null,
        item.deadline ? `截止 ${item.deadline}` : null,
        overdue ? `已逾期 ${Math.abs(days)} 天` : dueToday ? '今天截止' : days === 1 ? '明天截止' : days != null ? `还剩 ${days} 天` : null,
        item.status === '待修改' ? '老师要求修改' : null,
      ]
        .filter(Boolean)
        .join(' · '),
      when: item.deadline || null,
      href: `/yungu/task/${item.id}`,
      cta: '查看作业要求',
    });
  }

  const unread = Number(yungu.unread || 0);
  if (unread > 0) {
    push({
      id: 'yungu:unread',
      kind: 'yungu',
      score: SCORE.yunguUnread + Math.min(10, unread),
      tone: 'info',
      title: `云谷有 ${unread} 条未读通知`,
      detail: '作业评论、待提交提醒或学习反馈',
      href: '/yungu',
      cta: '查看通知',
    });
  }
}

function dueDaysScore(days) {
  if (days == null) return 30;
  if (days <= 3) return 60;
  if (days <= 7) return 42;
  return 20;
}

// ─────────────────────────── 课程 ───────────────────────────

function collectClasses(facts, push, { relaxed }) {
  const yungu = facts?.yungu;
  if (!yungu?.ok) return;
  const current = yungu.currentCourse;
  const next = yungu.nextCourse;
  const toAbs = (course) =>
    isoFromZoned(facts.dateStr, course.startMin, facts.timeZone);

  if (current) {
    push({
      id: `class:now:${current.name}:${current.start}`,
      kind: 'class',
      score: SCORE.classCurrent,
      tone: 'info',
      title: `正在上 ${current.name}`,
      detail: [current.start && current.end ? `${current.start}–${current.end}` : null, current.location || null]
        .filter(Boolean)
        .join(' · '),
      when: current.start || null,
      startAbs: toAbs(current),
      href: '/yungu?tab=schedule',
      cta: '查看课表',
    });
  }

  if (next) {
    const until = Number(next.minutesUntil);
    const upcoming = Number.isFinite(until) && until >= 0 && until <= 180;
    if (upcoming || (relaxed && next)) {
      const score = upcoming
        ? Math.max(SCORE.classSoon - until / 6, 55)
        : 26;
      push({
        id: `class:next:${next.name}:${next.start}`,
        kind: 'class',
        score,
        tone: upcoming && until <= 30 ? 'warn' : 'info',
        // 标题里只写绝对时间；「还有多久」由前端实时算，缓存里不放易过期的话。
        title: `下一节课 ${next.start || ''}：${next.name}`.trim(),
        detail: [next.start && next.end ? `${next.start}–${next.end}` : next.start || null, next.location || null]
          .filter(Boolean)
          .join(' · '),
        when: next.start || null,
        startAbs: toAbs(next),
        href: '/yungu?tab=schedule',
        cta: '查看课表',
      });
    }
  }

  // 今天没课了（晚上/课间无下一节）→ 给「明天第一节」，startAbs 供前端实时倒计时。
  const tomorrowFirst = yungu.tomorrowFirstCourse;
  if (!current && !next && tomorrowFirst?.startMin != null) {
    const tomorrowStr = new Date(Date.parse(`${facts.dateStr}T00:00:00Z`) + 86400000)
      .toISOString()
      .slice(0, 10);
    push({
      id: `class:tomorrow:${tomorrowFirst.name}:${tomorrowFirst.start}`,
      kind: 'class',
      score: relaxed ? 30 : SCORE.classTomorrow,
      tone: 'info',
      // 标题只写绝对时间，倒计时由前端实时算。
      title: `明天第一节 ${tomorrowFirst.start || ''}：${tomorrowFirst.name}`.trim(),
      detail: [
        tomorrowFirst.start && tomorrowFirst.end
          ? `${tomorrowFirst.start}–${tomorrowFirst.end}`
          : tomorrowFirst.start || null,
        tomorrowFirst.location || null,
      ]
        .filter(Boolean)
        .join(' · '),
      when: tomorrowFirst.start || null,
      startAbs: isoFromZoned(tomorrowStr, tomorrowFirst.startMin, facts.timeZone),
      href: '/yungu?tab=schedule',
      cta: '查看课表',
    });
  }
}

// ─────────────────────────── 看板待办 ───────────────────────────

function collectTasks(facts, push, { relaxed }) {
  const tasks = facts?.tasks;
  if (!tasks?.ok) return;
  for (const item of tasks.items || []) {
    const score = item.overdue
      ? SCORE.taskOverdue + Math.min(6, Number(item.overdueDays || 0))
      : SCORE.taskDueToday;
    if (!relaxed && score < STRICT_MIN_SCORE) continue;
    push({
      id: `task:${item.id}`,
      kind: 'task',
      score,
      tone: item.overdue ? 'warn' : 'info',
      title: item.title,
      detail: item.overdue
        ? `已逾期 ${item.overdueDays} 天${item.project ? ` · ${item.project}` : ''}`
        : `今天到期${item.project ? ` · ${item.project}` : ''}`,
      when: item.when || null,
      href: '/kanban',
      cta: '打开看板',
    });
  }
}

// ─────────────────────────── 承诺 ───────────────────────────

function collectPromises(facts, push, { relaxed }) {
  const promises = facts?.promises;
  if (!promises?.ok) return;
  for (const item of promises.due || []) {
    const overdue = item.overdue;
    push({
      id: `promise:${item.id}`,
      kind: 'promise',
      score: overdue ? SCORE.promiseOverdue : SCORE.promiseDueSoon,
      tone: overdue ? 'warn' : 'info',
      title: `答应${item.counterparty ? ` ${item.counterparty} ` : ''}的事还没做`,
      detail: [item.task || item.quote, item.dueLabel].filter(Boolean).join(' · '),
      when: item.dueAt || null,
      href: '/kanban',
      cta: '去处理',
    });
  }
}

// ─────────────────────────── 钉钉 ───────────────────────────

function collectDingTalk(facts, push, { relaxed }) {
  const ding = facts?.dingtalk;
  if (!ding?.ok) return;
  for (const item of ding.needsReply || []) {
    // 机器人垃圾内容（如 DeepSeek 的思考过程）直接跳过。
    if (isJunkDingtalk(item.sender, item.excerpt)) continue;
    const actionable = isActionableDingtalk(item.excerpt);
    // 钉钉候选收紧：@我 > 提问 > 能提取出待办/日程的。普通私聊闲聊不进池。
    if (!item.mention && !item.question && !actionable) continue;
    const score = item.mention
      ? SCORE.dingtalkMention - Math.min(20, Number(item.ageHours || 0) * 2)
      : item.question
        ? SCORE.dingtalkQuestion - Math.min(20, Number(item.ageHours || 0) * 2)
        : SCORE.dingtalkActionable - Math.min(20, Number(item.ageHours || 0) * 2);
    if (!relaxed && score < STRICT_MIN_SCORE) continue;
    push({
      id: `dingtalk:${item.conversationId}`,
      kind: 'dingtalk',
      score,
      tone: score >= 70 ? 'warn' : 'info',
      title: item.isDirect
        ? `${item.title} 发来消息`
        : item.mention
          ? `${item.title} 里有 @你 的消息`
          : `${item.title}：${item.question ? '有人提问' : '有待办/日程'}`,
      detail: [item.sender ? `${item.sender}：` : '', truncate(item.excerpt, 60)].filter(Boolean).join(''),
      when: item.at || null,
      href: '/dingtalk-monitor',
      cta: '去看消息',
    });
  }

  if (relaxed) {
    for (const group of ding.activeGroups || []) {
      push({
        id: `dingtalk:active:${group.conversationId}`,
        kind: 'dingtalk',
        score: SCORE.activeGroup,
        tone: 'info',
        title: `${group.title} 有新消息`,
        detail: `${group.count} 条新消息`,
        when: group.lastAt || null,
        href: '/dingtalk-monitor',
        cta: '查看会话',
      });
    }
  }
}

// ─────────────────────────── 预算 / 用量 ───────────────────────────

function collectBudget(facts, push, { relaxed }) {
  const budget = facts?.budget;
  if (!budget?.ok) return;

  const daily = budget.daily;
  if (daily?.limit > 0) {
    const pct = Math.round((Number(daily.used) / Number(daily.limit)) * 100);
    if (pct >= 100) {
      push({
        id: 'budget:daily',
        kind: 'status',
        score: SCORE.budgetDailyOver,
        tone: 'warn',
        title: '今日模型预算已用完',
        detail: `已用 ¥${fixed(daily.used)} / ¥${fixed(daily.limit)}`,
        href: '/usage',
        cta: '查看用量',
      });
    } else if (pct >= 80) {
      push({
        id: 'budget:daily',
        kind: 'status',
        score: SCORE.budgetDailyWarn,
        tone: 'warn',
        title: `今日预算已用 ${pct}%`,
        detail: `¥${fixed(daily.used)} / ¥${fixed(daily.limit)}`,
        href: '/usage',
        cta: '查看用量',
      });
    }
  }

  const monthly = budget.monthly;
  if (monthly?.limit > 0) {
    const pct = Math.round((Number(monthly.used) / Number(monthly.limit)) * 100);
    if (pct >= 80) {
      push({
        id: 'budget:monthly',
        kind: 'status',
        score: SCORE.budgetMonthly + (pct >= 95 ? 6 : 0),
        tone: 'warn',
        title: `本月预算已用 ${pct}%`,
        detail: `¥${fixed(monthly.used)} / ¥${fixed(monthly.limit)}`,
        href: '/usage',
        cta: '查看用量',
      });
    }
  }
}

// ─────────────────────────── 流水线 ───────────────────────────

function collectGitlab(facts, push) {
  const gitlab = facts?.gitlab;
  if (gitlab?.ok && Number(gitlab.failed || 0) > 0) {
    push({
      id: 'gitlab:pipeline',
      kind: 'status',
      score: SCORE.pipelineFailed + Math.min(10, Number(gitlab.failed)),
      tone: 'warn',
      title: `${gitlab.failed} 条流水线失败`,
      detail: gitlab.todos ? `另有 ${gitlab.todos} 条 GitLab 待办` : '点击查看失败详情',
      href: '/gitlab',
      cta: '查看流水线',
    });
  }
}

// ─────────────────────────── 邮件 ───────────────────────────

function collectMail(facts, push, { relaxed }) {
  const mail = facts?.mail;
  if (!mail?.ok) return;
  const unread = Number(mail.unread || 0);
  if (unread <= 0) return;
  const top = (mail.items || [])[0] || null;
  push({
    id: 'mail:unread',
    kind: 'mail',
    score: SCORE.mailUnread + Math.min(10, unread),
    tone: 'info',
    title: `邮箱有 ${unread} 封未读`,
    detail: top ? `${top.from || '未知发件人'}：${truncate(top.subject || '', 50)}` : '打开邮箱查看',
    href: '/mail',
    cta: '打开邮箱',
  });
}

// ─────────────────────────── 兜底：整体概览 ───────────────────────────

function collectOverview(facts, push) {
  const yungu = facts?.yungu;
  const tasks = facts?.tasks;
  const budget = facts?.budget;

  const bits = [];
  if (yungu?.ok) bits.push(`待交 ${Number(yungu.pendingCount || 0)}`);
  if (tasks?.ok) bits.push(`待办 ${Number(tasks.openCount || 0)}`);
  if (budget?.ok && budget.monthly?.limit > 0) {
    const pct = Math.round((Number(budget.monthly.used) / Number(budget.monthly.limit)) * 100);
    bits.push(`本月预算 ${pct}%`);
  }
  if (bits.length === 0) return;

  push({
    id: 'overview:state',
    kind: 'status',
    score: SCORE.stateOverview,
    tone: 'info',
    title: '当前状态平稳',
    detail: bits.join(' · '),
    href: null,
    cta: null,
  });
}

// ─────────────────────────── 小工具 ───────────────────────────

function truncate(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function fixed(value) {
  return Number(value || 0).toFixed(2);
}

export { SCORE as CANDIDATE_SCORES, truncate as truncateText };
