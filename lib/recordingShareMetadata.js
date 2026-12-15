/**
 * 兼容层：从任意格式的课堂纪要里提取课名/日期/动作项，并在写盘前补全
 * WorkDash 的规范 frontmatter 字段。
 *
 * 只服务于 recording-share 导入链路；本地已有笔记、会议模块生成的笔记不经过
 * 这里。所有解析都尽量不抛错，最差返回空候选，让调用方继续降级。
 */
import matter from 'gray-matter';
import {
  classifyCourse,
  TAXONOMY_VERSION,
} from './meetingPipeline/taxonomy.js';
import { normalizeCourseName } from './recordingShareMatch.js';

const COURSE_KEYS = [
  'Subject',
  'subject',
  'Course',
  'course',
  'Course Name',
  'CourseName',
  'course_name',
  'courseName',
  'course_code',
  'Course Code',
  '课程',
  '科目',
  '课程名称',
];

const ALIAS_KEYS = [
  'course_aliases',
  'courseAliases',
  'Course-Aliases',
  'Course Aliases',
  'aliases',
  'alias',
  '别名',
  '课程别名',
];

const DATE_KEYS = [
  'Date',
  'date',
  '授课日期',
  '日期',
  'Class Date',
  'class_date',
];

const TRANSCRIPT_HEADING_RE =
  /^##\s+(?:Transcript|逐字稿|转写|完整转写|课堂原文)\s*$/im;
const ACTION_HEADING_RE =
  /^##\s+(?:Homework\s*(?:&|and)?\s*Assignments?|Assignments?|Homework|Action Items?|Todo|To-do|Tasks?|作业|课后任务|课程任务|待办|任务)\s*$/im;
const TAXONOMY_PATH_RE =
  /^(?:concepts|subjects?|domains?|areas?|projects?|people)\//i;

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n');
}

function unquote(value) {
  const text = String(value ?? '').trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    return text.slice(1, -1).trim();
  }
  return text;
}

/** Flatten arrays/objects/strings into a clean string list. */
export function flattenValues(value, out = []) {
  if (value === null || value === undefined) return out;
  if (Array.isArray(value)) {
    for (const item of value) flattenValues(item, out);
    return out;
  }
  if (value instanceof Date) {
    out.push(value.toISOString().slice(0, 10));
    return out;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) flattenValues(item, out);
    return out;
  }
  const text = unquote(value);
  if (!text) return out;
  // 数组/对象之外的字符串：按常见分隔符拆开，但保留只有一个片段的值。
  const parts = text
    .split(/[,，、;；|]/)
    .map((part) => unquote(part))
    .filter(Boolean);
  if (parts.length > 1) out.push(...parts);
  else out.push(text);
  return out;
}

function keyIndex(data) {
  const map = new Map();
  for (const [key, value] of Object.entries(data || {})) {
    map.set(String(key).toLowerCase(), value);
  }
  return map;
}

function readKey(data, names) {
  const map = keyIndex(data);
  for (const name of names) {
    const value = map.get(String(name).toLowerCase());
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function hasValue(data, names) {
  const value = readKey(data, names);
  return value !== undefined && value !== null && value !== '';
}

/** 规范小写字段必须精确判断，避免 `Subject` 把 `subject` 当成已存在。 */
function hasExactValue(data, key) {
  if (!data || !Object.prototype.hasOwnProperty.call(data, key)) return false;
  const value = data[key];
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value) && value.length === 0) return false;
  return true;
}

function parseScalar(value) {
  const text = unquote(value);
  if (!text) return '';
  if (/^(?:true|yes|on)$/i.test(text)) return true;
  if (/^(?:false|no|off)$/i.test(text)) return false;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (/^\[.*\]$/.test(text)) {
    return text
      .slice(1, -1)
      .split(/[,，]/)
      .map((item) => unquote(item))
      .filter(Boolean);
  }
  return text;
}

/**
 * 宽松 key-value 解析：用于缺少 `---`、YAML 语法坏了、或只有正文头部的纪要。
 * 支持 `key: value`、`key：value`、缩进 `- item` 列表。
 */
function parseLooseKeyValues(text) {
  const data = {};
  const lines = String(text || '').split('\n');
  let currentKey = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(/^([^\s:#][^:：]*?)\s*[:：]\s*(.*)$/);
    if (match) {
      const key = match[1].trim();
      const value = match[2].trim();
      if (!key || key.length > 40) {
        currentKey = null;
        continue;
      }
      if (!value) {
        // 可能是 `key:` 后面跟缩进列表。
        const items = [];
        let j = i + 1;
        while (j < lines.length) {
          const item = lines[j].match(/^\s+[-*]\s+(.*)$/);
          if (!item) break;
          const text = unquote(item[1]);
          if (text) items.push(text);
          j += 1;
        }
        if (items.length) {
          data[key] = items;
          i = j - 1;
          currentKey = null;
          continue;
        }
        currentKey = key;
        data[key] = '';
        continue;
      }
      data[key] = parseScalar(value);
      currentKey = key;
      continue;
    }
    const item = line.match(/^\s+[-*]\s+(.*)$/);
    if (item && currentKey) {
      const text = unquote(item[1]);
      if (!text) continue;
      if (!Array.isArray(data[currentKey])) {
        data[currentKey] = data[currentKey] ? [data[currentKey]] : [];
      }
      data[currentKey].push(text);
    }
  }
  return data;
}

function mergeData(base, extra) {
  const merged = { ...(base || {}) };
  for (const [key, value] of Object.entries(extra || {})) {
    if (
      merged[key] === undefined ||
      merged[key] === null ||
      merged[key] === '' ||
      (Array.isArray(merged[key]) && merged[key].length === 0)
    ) {
      merged[key] = value;
    }
  }
  return merged;
}

function tryParseYaml(block) {
  try {
    const parsed = matter(`---\n${block}\n---\n`).data;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 解析任意格式的笔记，返回 { data, content }。
 * 支持：标准 YAML、```yaml/```json 代码块、JSON frontmatter、缺少结束分隔符、
 * BOM/CRLF，以及完全没有 frontmatter 的纯正文。
 */
export function parseNote(raw) {
  const text = normalizeNewlines(stripBom(raw));
  if (!text.trim()) return { data: {}, content: '' };

  // 代码块包裹的 frontmatter：```yaml ... ``` / ```json ... ```
  const fenced = text.match(
    /^\s*```(?:ya?ml|json)?\s*\n([\s\S]*?)\n```\s*(?:\n|$)/i,
  );
  if (fenced) {
    let data = tryParseYaml(fenced[1]);
    if (!data) {
      try {
        const json = JSON.parse(fenced[1]);
        if (json && typeof json === 'object' && !Array.isArray(json))
          data = json;
      } catch {
        // ignore
      }
    }
    if (data) {
      return {
        data: mergeData(data, parseLooseKeyValues(fenced[1])),
        content: text.slice(fenced[0].length).trim(),
      };
    }
  }

  const leading = text.match(
    /^\s*---[ \t]*\n([\s\S]*?)(?:\n---[ \t]*(?:\n|$)|\n\.\.\.[ \t]*(?:\n|$))/,
  );
  if (leading) {
    const block = leading[1];
    let data = tryParseYaml(block);
    if (!data && block.trim().startsWith('{')) {
      try {
        const json = JSON.parse(block);
        if (json && typeof json === 'object' && !Array.isArray(json))
          data = json;
      } catch {
        // ignore
      }
    }
    // YAML 可能因为中文冒号/未加引号而失败；用逐行解析兜底。
    data = mergeData(data || {}, parseLooseKeyValues(block));
    return { data, content: text.slice(leading[0].length).trim() };
  }

  // 缺少结束 `---`：把开头到第一个空行/正文标题前当成 frontmatter 试一次。
  if (/^\s*---[ \t]*\n/.test(text)) {
    const bodyStart = text.search(
      /\n(?:#{1,6}\s|>\s|第[一二三四五六七八九十]+[章节])/,
    );
    const block = bodyStart === -1 ? text.slice(4) : text.slice(4, bodyStart);
    const data = mergeData(
      tryParseYaml(block) || {},
      parseLooseKeyValues(block),
    );
    if (Object.keys(data).length) {
      return {
        data,
        content: bodyStart === -1 ? '' : text.slice(bodyStart + 1).trim(),
      };
    }
  }

  return { data: {}, content: text.trim() };
}

function isNoiseHint(value) {
  const text = String(value || '').trim();
  if (!text || text.length > 80) return true;
  if (TAXONOMY_PATH_RE.test(text)) return true;
  if (/^https?:\/\//i.test(text)) return true;
  if (/^[\d\s:/.-]+$/.test(text)) return true;
  if (
    /^(?:class summary|课程纪要|课堂纪要|未分类|unknown|n\/a|none)$/i.test(text)
  ) {
    return true;
  }
  return false;
}

function pushHint(list, value) {
  for (const item of flattenValues(value)) {
    if (!isNoiseHint(item) && !list.includes(item)) list.push(item);
  }
}

function h1Line(body) {
  const match = String(body || '').match(/^#\s+(.+)$/m);
  return match?.[1]?.trim() || '';
}

export function stripDateFromTitle(title) {
  return String(title || '')
    .replace(
      /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:\s+\d{1,2}:\d{2})?\s*[-–—:：]\s*/,
      '',
    )
    .trim();
}

/** 从 frontmatter + 正文头部收集课名候选（保持置信度顺序）。 */
export function collectCourseHints(data, body) {
  const hints = [];
  pushHint(hints, readKey(data, COURSE_KEYS));
  pushHint(hints, readKey(data, ALIAS_KEYS));

  const head = String(body || '')
    .split('\n')
    .slice(0, 30)
    .join('\n');
  const inlineRe =
    /^\s*(?:[-*]\s*)?(?:Subject|subject|Course|course|课程|科目|课程名称)\s*[:：]\s*(.+)$/gm;
  for (const match of head.matchAll(inlineRe)) pushHint(hints, match[1]);

  const title = h1Line(body);
  if (title) {
    pushHint(hints, stripDateFromTitle(title));
    pushHint(hints, title);
    for (const part of title.split(/\s+[-–—]\s+/)) pushHint(hints, part);
  }

  return hints;
}

function toIsoDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const text = unquote(value);
  if (!text) return null;
  const match = text.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/);
  if (match) {
    const [, y, m, d] = match;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return null;
}

/** 日期候选：frontmatter → 正文头部 → H1。 */
export function extractDateHint(data, body) {
  const fromData = toIsoDate(readKey(data, DATE_KEYS));
  if (fromData) return fromData;

  const title = h1Line(body);
  const fromTitle = toIsoDate(title);
  if (fromTitle) return fromTitle;

  const head = String(body || '').slice(0, 2000);
  const inline = head.match(/^\s*(?:Date|date|日期|授课日期)\s*[:：]\s*(.+)$/m);
  if (inline) return toIsoDate(inline[1]);
  return null;
}

export function beijingDate(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  return new Date(time + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function beijingHm(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  return new Date(time + 8 * 60 * 60 * 1000).toISOString().slice(11, 16);
}

function minutesOf(hm) {
  const match = String(hm || '').match(/^(\d{1,2}):(\d{2})/);
  if (!match) return Number.NaN;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function sameCourseName(a, b) {
  const left = normalizeCourseName(a);
  const right = normalizeCourseName(b);
  return Boolean(left && right && left === right);
}

/** 在一组接口课名里用 alias 匹配，返回接口侧课名。 */
export function matchCourseName(candidates, aliases) {
  const list = [
    ...new Set(
      (Array.isArray(candidates) ? candidates : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean),
    ),
  ];
  if (!list.length) return null;
  for (const alias of aliases || []) {
    const exact = list.find((name) => sameCourseName(name, alias));
    if (exact) return exact;
  }
  return null;
}

/**
 * 课名解析：任务/接口优先，课表其次，正文 alias 兜底。
 * @returns {{name: string, source: string}}
 */
export function resolveCourseFromIndex({
  transcript,
  tasks = [],
  schedule = [],
  hints = [],
} = {}) {
  const taskId = transcript?.task_id ?? transcript?.taskId;
  if (taskId !== undefined && taskId !== null) {
    const task = (Array.isArray(tasks) ? tasks : []).find(
      (item) => String(item?.id) === String(taskId),
    );
    const name = String(task?.course_name || task?.course_code || '').trim();
    if (name) return { name, source: 'task' };
  }

  const direct = String(
    transcript?.course_name || transcript?.course_code || '',
  ).trim();
  if (direct) return { name: direct, source: 'transcript' };

  const date = beijingDate(transcript?.starts_at);
  const hm = beijingHm(transcript?.starts_at);
  if (date && hm) {
    const sameDay = (Array.isArray(schedule) ? schedule : []).filter(
      (entry) =>
        entry?.date === date &&
        entry?.start &&
        entry?.end &&
        entry.start <= hm &&
        hm < entry.end,
    );
    if (sameDay.length === 1) {
      return { name: sameDay[0].name, source: 'schedule' };
    }
    if (sameDay.length > 1) {
      const byAlias = matchCourseName(
        sameDay.map((entry) => entry.name),
        hints,
      );
      if (byAlias) return { name: byAlias, source: 'schedule-alias' };
      const pivot = minutesOf(hm);
      const closest = [...sameDay].sort(
        (a, b) =>
          Math.abs(minutesOf(a.start) - pivot) -
          Math.abs(minutesOf(b.start) - pivot),
      )[0];
      if (closest?.name) return { name: closest.name, source: 'schedule' };
    }
  }

  const taskName = matchCourseName(
    (Array.isArray(tasks) ? tasks : []).map((item) => item?.course_name),
    hints,
  );
  if (taskName) return { name: taskName, source: 'task-alias' };

  const scheduleName = matchCourseName(
    (Array.isArray(schedule) ? schedule : []).map((entry) => entry?.name),
    hints,
  );
  if (scheduleName) return { name: scheduleName, source: 'schedule-alias' };

  const hint = (Array.isArray(hints) ? hints : []).find(
    (item) => !isNoiseHint(item),
  );
  if (hint) return { name: hint, source: 'frontmatter' };

  return { name: '', source: 'unknown' };
}

function sectionBody(body, headingRe) {
  const text = String(body || '');
  const match = headingRe.exec(text);
  if (!match) return '';
  const start = match.index + match[0].length;
  const rest = text.slice(start);
  const next = rest.search(/^##\s+/m);
  return next === -1 ? rest : rest.slice(0, next);
}

function cleanupActionItem(line) {
  let text = String(line || '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\[[ xX]\]\s*/, '')
    .replace(/^\s*>\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Structured homework groups (`**任务**：…` / `**交付**：…`) only contribute
  // their task line; the other labels describe it rather than add a new task.
  const labelled =
    /^\*\*(任务|交付|截止|评分关注|作业|交付形式)\*\*\s*[：:]\s*(.*)$/.exec(
      text,
    );
  if (labelled) {
    if (!/^任务$/.test(labelled[1])) return '';
    text = labelled[2].trim();
  }
  text = text.replace(/^["'“”]+|["'“”]+$/g, '').trim();
  if (!text) return '';
  if (/^(?:无|暂无|没有|none|n\/a|nil|-+|—+)$/i.test(text)) return '';
  if (/^(?:no explicit action items?|无明确行动项|无作业)/i.test(text))
    return '';
  return text;
}

function listItems(text) {
  const items = [];
  for (const line of String(text || '').split('\n')) {
    if (!/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) continue;
    const cleaned = cleanupActionItem(line);
    if (cleaned && !items.includes(cleaned)) items.push(cleaned);
  }
  return items;
}

/** 只从摘要区提取动作项，绝不扫描完整 Transcript。 */
export function extractActionItems(body) {
  const text = String(body || '');
  const transcript = TRANSCRIPT_HEADING_RE.exec(text);
  const summary = transcript ? text.slice(0, transcript.index) : text;

  const items = [];
  for (const match of summary.matchAll(
    /^##\s+(?:Homework\s*(?:&|and)?\s*Assignments?|Assignments?|Homework|Action Items?|Todo|To-do|Tasks?|作业|课后任务|课程任务|待办|任务)\s*$/gim,
  )) {
    const start = match.index + match[0].length;
    const rest = summary.slice(start);
    const next = rest.search(/^##\s+/m);
    const section = next === -1 ? rest : rest.slice(0, next);
    for (const item of listItems(section)) {
      if (!items.includes(item)) items.push(item);
    }
  }

  // No action/homework heading means no action items. Scanning the whole
  // summary used to catch legacy formats, but new class notes deliberately
  // contain no homework section, and their 考点 bullet points are not tasks.
  return items.slice(0, 50);
}

const DOMAIN_BY_SUBJECT = {
  设计: 'design',
  数学: 'mathematics',
  物理: 'physics',
  英语: 'language',
  语文: 'language',
  全球理解: 'humanities',
  AI建模: 'computer-science',
  软件工程: 'computer-science',
  体育: 'physical-education',
};

const DOMAIN_KEYWORDS = [
  { re: /设计史|design\s*history/i, domain: 'design-history' },
  { re: /建筑设计|architecture/i, domain: 'architecture' },
  { re: /编程|算法|软件工程|computer\s*science/i, domain: 'computer-science' },
  { re: /物理|physics/i, domain: 'physics' },
  { re: /数学|微积分|calculus|mathematic/i, domain: 'mathematics' },
];

/** 缺 domain tag 时按学科/正文保守补一个。 */
export function inferDomainTags({
  existingTags = [],
  subject = '',
  body = '',
} = {}) {
  const tags = flattenValues(existingTags);
  const existingDomains = tags.filter((tag) => /^domain\//i.test(tag));
  if (existingDomains.length) return existingDomains;

  for (const { re, domain } of DOMAIN_KEYWORDS) {
    if (re.test(String(body || ''))) return [`domain/${domain}`];
  }
  const mapped = DOMAIN_BY_SUBJECT[String(subject || '').trim()];
  return [`domain/${mapped || 'education'}`];
}

function mergeTagList(...values) {
  const out = [];
  for (const value of values) {
    for (const tag of flattenValues(value)) {
      const cleaned = String(tag).trim().replace(/^#/, '');
      if (cleaned && !out.includes(cleaned)) out.push(cleaned);
    }
  }
  return out;
}

/**
 * 补全接口导入笔记的 frontmatter。
 * - 已有值不覆盖；course_aliases 做并集。
 * - meeting_kind 与现有课程纪要保持一致：不主动添加。
 * - 只改内存对象，不写盘。
 */
export function enrichClassSummaryFrontmatter(data, body, opts = {}) {
  const courseName = String(opts.courseName || '').trim();
  const date = String(opts.date || '').trim();
  const source = data && typeof data === 'object' ? { ...data } : {};
  const classification = classifyCourse(
    courseName || readKey(source, COURSE_KEYS) || '',
  );

  const type = readKey(source, ['type', 'Type']);
  if (!type || /^class-summary$/i.test(String(type))) {
    source.type = 'lesson';
  }

  if (courseName) source.Subject = courseName;
  else if (!hasExactValue(source, 'Subject')) {
    source.Subject = classification.course || '';
  }

  if (!hasExactValue(source, 'category')) {
    source.category = classification.category;
  }

  if (!hasExactValue(source, 'subject') && classification.subject) {
    source.subject = classification.subject;
  }

  if (
    !hasExactValue(source, 'course') &&
    (classification.course || courseName)
  ) {
    source.course = classification.course || courseName;
  }

  const aliases = mergeTagList(
    readKey(source, ALIAS_KEYS),
    classification.courseAliases,
  );
  if (aliases.length) source.course_aliases = aliases;

  const subjectSlugs = mergeTagList(
    readKey(source, ['subjects', 'Subjects']),
    classification.subjectSlug ? [classification.subjectSlug] : [],
  );
  if (subjectSlugs.length) source.subjects = subjectSlugs;

  if (!hasExactValue(source, 'taxonomy_version')) {
    source.taxonomy_version = TAXONOMY_VERSION;
  }
  if (!hasExactValue(source, 'needs_review') && classification.needsReview) {
    source.needs_review = true;
  }

  if (
    !hasExactValue(source, 'Action Items') &&
    !hasExactValue(source, 'action_items') &&
    !hasExactValue(source, 'ActionItems')
  ) {
    const items = extractActionItems(body);
    if (items.length) source['Action Items'] = items;
  }

  if (
    !hasExactValue(source, 'Date') &&
    !hasExactValue(source, 'date') &&
    date
  ) {
    source.Date = date;
  }

  const existingTags = readKey(source, ['tags', 'Tags']);
  const hasSubjectTag = flattenValues(existingTags).some((tag) =>
    /^subject\//i.test(String(tag)),
  );
  const tags = mergeTagList(
    existingTags,
    ['type/class-summary'],
    !hasSubjectTag && courseName ? [`subject/${courseName}`] : [],
    inferDomainTags({
      existingTags,
      subject: classification.subject || courseName,
      body,
    }),
  );
  if (tags.length) source.tags = tags;

  return source;
}
