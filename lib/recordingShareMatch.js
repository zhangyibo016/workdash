/**
 * Pure matching helpers for recording-share auto-submit.
 * Kept free of S3/network imports so they can be unit-tested cheaply.
 */
const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 课程名归一：去掉学期后缀 I、括号、空格和分隔符。 */
export function normalizeCourseName(raw) {
  let value = String(raw || '')
    .normalize('NFKC')
    .trim()
    .replace(/[（(][^）)]*[）)]/g, ' ');
  // 只去掉「空格/连字符 + I」的学期后缀；不能误伤以 AI 结尾的课名。
  value = value.replace(/[\s\-_—–]+(?:i|Ⅰ)$/i, '');
  return value.toLowerCase().replace(/[\s\-_—–·:：,，.。\/]+/g, '');
}

/** ISO 时间 → 北京时间日期 YYYY-MM-DD。 */
export function beijingDate(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  return new Date(time + BJ_OFFSET_MS).toISOString().slice(0, 10);
}

export function meetingDateKey(date) {
  const value = String(date || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

const DATE_LINE_RE = /^\s*(?:date|日期)\s*[:：]\s*\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/im;

/**
 * 平台按正文开头的日期核对任务日期，缺了或写错结算时 date_wrong −7。
 * 日期必须取任务 starts_at 的上海日期，不能用服务器本地日期。
 * 正文已经自带日期头时原样返回，避免重复加。
 */
export function withDateHeader(text, startsAt) {
  const body =
    typeof text === 'string' ? text.replace(/^\uFEFF/, '').trim() : '';
  if (!body) return body;
  const day = beijingDate(startsAt);

  const fm = body.match(/^---[ \t]*\n([\s\S]*?)\n[ \t]*---[ \t]*(?:\n|$)/);
  if (fm) {
    // 已经有 frontmatter：日期写进去，别在其前面再叠一层 `---`。
    // 放在最前面，保证平台在正文开头就能读到日期。
    if (DATE_LINE_RE.test(fm[1])) return body;
    if (!day) return body;
    return `---\nDate: ${day}\n${fm[1]}\n---\n${body.slice(fm[0].length)}`;
  }

  // 只认真正的正文开头：前三行里的 `Date:`/`日期:`。正文中段出现
  // 「Date: ...」不算，避免因此漏加日期头。
  const head = body.split('\n', 3).join('\n');
  if (DATE_LINE_RE.test(head)) return body;
  if (!day) return body;
  return `---\nDate: ${day}\n---\n${body}`;
}

/**
 * 在任务列表里挑出唯一要交的任务。
 * 同一天同一门课有多个 40 分钟小节时，选离会议上传时间最近的那个，
 * 避免把同一份纪要同时塞进两节课。
 */
export function pickMatchingTask(tasks, { subject, meetingDate, createdAt }) {
  const day = meetingDateKey(meetingDate);
  const subjectKey = normalizeCourseName(subject);
  if (!day || !subjectKey) return null;

  const matches = (Array.isArray(tasks) ? tasks : []).filter(
    (task) =>
      task.status === 'assigned' &&
      normalizeCourseName(task.course_name) === subjectKey &&
      beijingDate(task.starts_at) === day,
  );
  if (!matches.length) return null;

  const pivot = createdAt ? Date.parse(createdAt) : Date.now();
  matches.sort((a, b) => {
    const aTime = Date.parse(a.starts_at);
    const bTime = Date.parse(b.starts_at);
    return (
      Math.abs(aTime - pivot) - Math.abs(bTime - pivot) || aTime - bTime
    );
  });
  return matches[0];
}
/**
 * 纪要中心「最近一次任务」：只挑还没交的任务（assigned）。
 * 已提交/已请假/已过期的任务继续留在下面的完整列表里，但不再占据主卡片。
 * 顺序：今天已开始的 → 下一个待上的 → 最近一次已开始但未交的。
 */
export function pickLatestOpenTask(
  tasks,
  { now = Date.now(), todayKey = null } = {},
) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const open = (Array.isArray(tasks) ? tasks : [])
    .filter((task) => task && task.status === 'assigned' && task.starts_at)
    .map((task) => ({ task, time: Date.parse(task.starts_at) }))
    .filter((row) => !Number.isNaN(row.time));

  const startedToday = open
    .filter(
      (row) => row.time <= nowMs && row.task.starts_date === todayKey,
    )
    .sort((a, b) => b.time - a.time)
    .map((row) => row.task);
  if (startedToday.length) return startedToday[0];

  const upcoming = open
    .filter((row) => row.time >= nowMs)
    .sort((a, b) => a.time - b.time)
    .map((row) => row.task);
  if (upcoming.length) return upcoming[0];

  const past = open
    .filter((row) => row.time < nowMs)
    .sort((a, b) => b.time - a.time)
    .map((row) => row.task);
  return past[0] || null;
}
