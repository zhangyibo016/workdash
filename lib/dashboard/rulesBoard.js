/**
 * lib/dashboard/rulesBoard.js — 确定性版面（纯函数）。
 *
 * 和 LLM 输出共用同一个 blocks 结构，所以：
 *  - 没有模型时，首页仍是同一套渲染代码；
 *  - 模型抖动/超预算时，用户看到的不是空白，而是一屏按价值分排好的建议。
 *
 * 版面不做「固定栏目」：块的数量、类型、顺序都由候选池和事实决定。
 */

const MAX_BLOCKS = 6;

/**
 * @param {object} args
 * @param {Array<object>} args.candidates
 * @param {object} args.facts
 * @param {object|null} args.digest
 * @returns {{blocks: Array<object>}}
 */
export function rulesBoard({ candidates = [], facts = {}, digest = null } = {}) {
  const blocks = [];
  const list = candidates.slice();

  if (list.length === 0) {
    blocks.push({
      id: 'b-empty',
      type: 'note',
      span: 2,
      tone: 'good',
      title: '现在没有要紧的事',
      say: emptySentence(facts),
    });
    blocks.push(metricsBlock(facts, 'b-metrics-empty', 2));
    if (digest) blocks.push(digestBlock(digest));
    return { blocks: blocks.filter(Boolean).slice(0, MAX_BLOCKS) };
  }

  // 1) 最值得看一眼的一条：独占 2 列。
  const top = list.shift();
  blocks.push({
    id: 'b-focus',
    type: 'focus',
    span: 2,
    tone: top.tone,
    candidates: [top.id],
    say: top.detail || '',
    cta: top.href ? { label: top.cta || '打开', href: top.href } : null,
  });

  // 2) 紧跟其后的事：一条列表块放下（前端可滚动），不再逐条铺开。
  const followUps = list.splice(0, 6);
  if (followUps.length > 0) {
    blocks.push({
      id: 'b-list',
      type: 'list',
      span: 2,
      tone: 'info',
      title: '也在等你',
      candidates: followUps.map((c) => c.id),
    });
  }

  // 3) 状态类数字：确定性数据，永远不经过模型。
  const metrics = metricsBlock(facts, 'b-metrics', 2);
  if (metrics) blocks.push(metrics);

  // 4) 早报：定时生成的长文，折叠展示。
  if (digest) blocks.push(digestBlock(digest));

  // 5) 还有剩余候选就再收一批，避免「只显示三条」的硬上限。
  const rest = list.splice(0, 4);
  if (rest.length > 0 && blocks.length < MAX_BLOCKS) {
    blocks.push({
      id: 'b-more',
      type: 'list',
      span: 2,
      tone: 'info',
      title: '顺带一提',
      candidates: rest.map((c) => c.id),
    });
  }

  return { blocks: blocks.filter(Boolean).slice(0, MAX_BLOCKS) };
}

export function metricsBlock(facts, id, span) {
  const items = [];

  const yungu = facts?.yungu;
  if (yungu?.ok) {
    items.push({
      key: 'yungu-pending',
      label: '待交作业',
      value: String(Number(yungu.pendingCount || 0)),
      pct: null,
      tone: Number(yungu.overdueCount || 0) > 0 ? 'warn' : 'default',
    });
  }

  const tasks = facts?.tasks;
  if (tasks?.ok) {
    items.push({
      key: 'tasks',
      label: '看板待办',
      value: String(Number(tasks.openCount || 0)),
      pct: null,
      tone: Number(tasks.overdueCount || 0) > 0 ? 'warn' : 'default',
    });
  }

  const budget = facts?.budget;
  if (budget?.ok && budget.daily?.limit > 0) {
    const pct = pctOf(budget.daily.used, budget.daily.limit);
    items.push({
      key: 'budget-daily',
      label: '今日预算',
      value: `${pct}%`,
      pct,
      tone: pct >= 80 ? 'warn' : 'default',
    });
  } else if (budget?.ok && budget.monthly?.limit > 0) {
    const pct = pctOf(budget.monthly.used, budget.monthly.limit);
    items.push({
      key: 'budget-monthly',
      label: '本月预算',
      value: `${pct}%`,
      pct,
      tone: pct >= 80 ? 'warn' : 'default',
    });
  }

  // CPU/内存/磁盘这类系统监控数字会过期且不可行动，不放进建议栏。
  const mail = facts?.mail;
  if (mail?.ok && Number(mail.unread || 0) > 0) {
    items.push({
      key: 'mail',
      label: '未读邮件',
      value: String(Number(mail.unread || 0)),
      pct: null,
      tone: 'default',
    });
  }

  if (items.length === 0) return null;
  return { id, type: 'metrics', span, tone: 'info', items: items.slice(0, 4) };
}

export function digestBlock(digest) {
  return {
    id: 'b-digest',
    type: 'digest',
    span: 4,
    tone: 'info',
    title: digest.title || '今日早报',
    say: digest.excerpt || '',
    date: digest.date || null,
    generatedAt: digest.generatedAt || null,
    markdown: digest.markdown || '',
    items: Array.isArray(digest.newsItems) ? digest.newsItems : [],
  };
}

function emptySentence(facts) {
  const failed = Array.isArray(facts?.meta?.failed) ? facts.meta.failed : [];
  if (failed.length > 0 && facts?.yungu?.ok === false && facts?.tasks?.ok === false) {
    return `有 ${failed.length} 个数据源暂时读取失败，稍后再看看。`;
  }
  const bits = [];
  const yungu = facts?.yungu;
  if (yungu?.ok && yungu.coursesToday?.length === 0) bits.push('今天没有课');
  if (yungu?.ok && Number(yungu.pendingCount || 0) === 0) bits.push('没有待交作业');
  if (facts?.tasks?.ok && Number(facts.tasks.openCount || 0) === 0) bits.push('看板是空的');
  if (facts?.mail?.ok && Number(facts.mail.unread || 0) === 0) bits.push('邮箱没有未读');
  if (bits.length === 0) return '课程、待办、钉钉和邮箱都没有需要立刻处理的内容。';
  return `${bits.join('，')}。`;
}

function pctOf(used, limit) {
  const l = Number(limit || 0);
  if (!(l > 0)) return 0;
  return Math.min(100, Math.round((Number(used || 0) / l) * 100));
}
