/**
 * lib/meetingPipeline/noteStructure.js — Canonical body structure for permanent
 * Obsidian notes produced by the meeting pipeline.
 *
 * The pipeline renders note bodies deterministically from whichever summary
 * shape it receives (LLM code path, opencode contract, or a legacy note that
 * still uses the old English headings). Two responsibilities live here:
 *
 *  1. Section schemas: one ordered list per note kind (`MEETING_BODY_SECTIONS`,
 *     `COURSE_BODY_SECTIONS`) plus an alias table so old headings and
 *     model-invented variants still land in the right section.
 *  2. Rendering: `renderMeetingBody` / `renderCourseBody` reorder sections into
 *     the canonical order, drop empty sections, deduplicate repeated headings,
 *     and keep the `## Transcript` anchor last.
 *
 * Content rules this module enforces structurally (the prompts enforce the
 * rest): a section only appears when it has content, and duplicate aliases of
 * the same section collapse into one.
 */

const MAX_TLDR_CHARS = 160;

function normalizeHeading(value) {
  return String(value || '')
    .replace(/[：:]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Meeting note sections, in reading order. `heading` is what gets written;
 * `aliases` are recognized inputs (old English templates, Chinese variants,
 * model drift). Order matters: it is the rendered order.
 */
export const MEETING_BODY_SECTIONS = [
  {
    heading: '会议目标',
    headingEn: 'Meeting Goal',
    aliases: [
      'meeting context & purpose',
      'meeting context and purpose',
      'meeting goal',
      'meeting purpose',
      'meeting background',
      '背景',
      '会议背景',
      '会议背景与目的',
    ],
  },
  {
    heading: '结论',
    headingEn: 'Decisions',
    aliases: [
      'decisions',
      'decision',
      'key decisions',
      '主要决定',
      '决议',
      '决定',
    ],
  },
  {
    heading: '行动项',
    headingEn: 'Action Items',
    aliases: [
      'action items',
      'action item',
      'next steps',
      'action',
      '行动项目',
      '行动项目与负责人',
      '待办事项',
    ],
  },
  {
    heading: '分歧与未决',
    headingEn: 'Open Questions',
    aliases: [
      'open questions & risks',
      'open questions and risks',
      'open questions',
      'risks',
      '未决问题',
      '待跟进事项',
      '分歧',
      '分歧与未决事项',
    ],
  },
  {
    heading: '待核实',
    headingEn: 'To Verify',
    aliases: [
      'uncertainties',
      'to verify',
      'needs verification',
      '待确认',
      '待核实事项',
      '存疑',
    ],
  },
  {
    heading: '讨论详情',
    headingEn: 'Discussion',
    aliases: [
      'key discussion themes',
      'discussion themes',
      'discussion',
      'core discussion points',
      '核心讨论要点',
      '关键讨论',
      '讨论要点',
      '讨论详情',
    ],
  },
];

/**
 * Class-summary (course mode) sections, in reading order. Concepts come after
 * the knowledge map on purpose: the map is the 30-second review entry point,
 * the details are the deep dive. Homework is deliberately absent — assignments
 * live in 云谷, and a homework heading is dropped during normalization.
 */
export const COURSE_BODY_SECTIONS = [
  {
    heading: '本课定位',
    headingEn: 'Lecture Overview',
    aliases: [
      'lecture overview',
      'course overview',
      'course summary',
      'class summary',
      'positioning',
      '课程概要',
      '课程总结',
      '本课概述',
      '本课定位',
    ],
  },
  {
    heading: '知识地图',
    headingEn: 'Knowledge Map',
    aliases: [
      'knowledge map',
      'concepts map',
      'concept map',
      '知识地图',
      '概念地图',
    ],
  },
  {
    heading: '逐概念详解',
    headingEn: 'Key Concepts',
    aliases: [
      'key concepts & definitions',
      'key concepts and definitions',
      'key concepts',
      'concepts & definitions',
      '核心概念',
      '知识点',
      '知识点与定义',
      '逐概念详解',
    ],
  },
  {
    heading: '公式与方法',
    headingEn: 'Methods & Formulas',
    aliases: [
      'methods, formulas & worked examples',
      'methods formulas & worked examples',
      'methods & formulas',
      'formulas & methods',
      '公式与方法',
      '方法与例题',
      '方法与公式',
    ],
  },
  {
    heading: '考点与老师强调',
    headingEn: 'Key Takeaways',
    aliases: [
      "teacher's emphases",
      'teacher emphases',
      'teacher emphasis',
      'emphases',
      'key takeaways',
      '考点与强调',
      '老师强调',
      '考点',
    ],
  },
  {
    heading: '待深挖',
    headingEn: 'Further Study',
    aliases: [
      'unresolved questions',
      'further study',
      'further questions',
      'open questions',
      '遗留问题',
      '待深挖问题',
      '待深入研究',
      '待深挖',
    ],
  },
];

/**
 * Course headings that are dropped outright instead of rendered. Homework is
 * tracked in 云谷 (task.yungu.org), not in class notes, so a model that still
 * emits the old `## 作业` block — or a legacy note being re-rendered — must not
 * leave it at the tail as an unknown section.
 */
const DROPPED_COURSE_HEADINGS = new Set(
  [
    '作业',
    '作业与任务',
    '课后任务',
    '课程任务',
    'homework',
    'homework & assignments',
    'homework and assignments',
    'assignments & homework',
    'assignments',
  ].map(normalizeHeading),
);

function aliasIndex(schema) {
  const index = new Map();
  for (const section of schema) {
    index.set(normalizeHeading(section.heading), section.heading);
    for (const alias of section.aliases || []) {
      index.set(normalizeHeading(alias), section.heading);
    }
  }
  return index;
}

const MEETING_ALIASES = aliasIndex(MEETING_BODY_SECTIONS);
const COURSE_ALIASES = aliasIndex(COURSE_BODY_SECTIONS);

/** One-line takeaway label, localized with the note's language. */
const TLDR_LABELS = {
  meeting: { zh: '一句话结论', en: 'TL;DR' },
  course: { zh: '本课一句话', en: 'In one sentence' },
};

const COLONS = { zh: '：', en: ': ' };

function headingFor(section, language) {
  return language === 'en'
    ? section.headingEn || section.heading
    : section.heading;
}

/** Localize a section list against its schema (unknown headings pass through). */
export function localizeSections(sections, schema, language) {
  const byKey = new Map(schema.map((section) => [section.heading, section]));
  return sections.map((section) => {
    const definition = byKey.get(section.heading);
    return {
      heading: definition ? headingFor(definition, language) : section.heading,
      body: section.body,
    };
  });
}

/**
 * Split a summary into its preface (title + blockquote) and top-level `##`
 * sections. `###` headings stay inside their parent section's body. Fenced
 * code blocks are ignored so a `##` inside an example is not treated as a
 * section boundary.
 *
 * @param {string} markdown
 * @returns {{preface:string, sections:Array<{heading:string,body:string}>}}
 */
export function splitTopSections(markdown) {
  const lines = String(markdown || '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const preface = [];
  const sections = [];
  let current = null;
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) inFence = !inFence;
    const match = !inFence ? /^##\s+(.+?)\s*$/.exec(trimmed) : null;
    if (match) {
      current = { heading: match[1].trim(), body: [] };
      sections.push(current);
      continue;
    }
    if (current) current.body.push(line);
    else preface.push(line);
  }

  return {
    preface: preface.join('\n').trim(),
    sections: sections
      .map((section) => ({
        heading: section.heading,
        body: section.body.join('\n').trim(),
      }))
      .filter((section) => section.heading),
  };
}

/**
 * Pull the one-line takeaway out of a summary preface. Accepts both a bare
 * blockquote and one with a bold label (`> **一句话结论**：…`).
 *
 * @param {string} preface
 * @returns {string}
 */
export function extractTldr(preface) {
  const quoted = String(preface || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^>\s?/.test(line))
    .map((line) => line.replace(/^>\s?/, '').trim())
    .filter(Boolean);
  if (!quoted.length) return '';
  const text = quoted
    .join(' ')
    .replace(/^\*\*[^*]+\*\*\s*[：:]\s*/, '')
    .replace(/^[^：:]{1,12}[：:]\s*/, '')
    .trim();
  if (!text) return '';
  return text.length > MAX_TLDR_CHARS
    ? `${text.slice(0, MAX_TLDR_CHARS).trim()}…`
    : text;
}

/**
 * Normalize a raw summary (or full existing note body) into the canonical
 * ordered section list. Sections that are empty are dropped, sections reached
 * through different aliases are merged (exact duplicate bodies collapse), and
 * unknown headings are dropped from the top level.
 *
 * @param {string} markdown
 * @param {Array<{heading:string,aliases:string[]}>} schema
 * @returns {{tldr:string, sections:Array<{heading:string,body:string}>}}
 */
export function normalizeNoteSections(markdown, schema) {
  const courseSchema = schema === COURSE_BODY_SECTIONS;
  const aliases = courseSchema ? COURSE_ALIASES : MEETING_ALIASES;
  const { preface, sections } = splitTopSections(markdown);

  // Keep the preface free of any title line that leaked in from the model.
  const prefaceBody = preface
    .split('\n')
    .filter((line) => !/^#\s+/.test(line.trim()))
    .join('\n')
    .trim();

  const buckets = new Map();
  const extras = [];
  for (const section of sections) {
    const canonical = aliases.get(normalizeHeading(section.heading));
    const body = section.body.trim();
    if (
      courseSchema &&
      DROPPED_COURSE_HEADINGS.has(normalizeHeading(section.heading))
    ) {
      // Homework is out of scope for class notes: drop the whole section
      // rather than hanging it off the note as an unknown heading.
      continue;
    }
    if (!canonical) {
      // Unknown top-level headings are kept at the end instead of silently
      // dropping content a model or an old contract put there.
      if (body) extras.push({ heading: section.heading, body });
      continue;
    }
    if (!buckets.has(canonical)) buckets.set(canonical, []);
    if (!body) continue;
    const existing = buckets.get(canonical);
    if (!existing.includes(body)) existing.push(body);
  }

  const tldr = extractTldr(prefaceBody);
  const remainder = prefaceBody
    .split('\n')
    .filter((line) => !/^>\s?/.test(line.trim()))
    .join('\n')
    .trim();

  const ordered = [];
  for (const section of schema) {
    const bodies = buckets.get(section.heading);
    if (!bodies || !bodies.length) continue;
    ordered.push({ heading: section.heading, body: bodies.join('\n\n') });
  }
  ordered.push(...extras);

  // A summary that arrived as prose with no headings at all (short meetings,
  // old contracts) still has to survive: park it under the first section so
  // nothing is silently dropped.
  if (!ordered.length && remainder) {
    ordered.push({ heading: schema[0].heading, body: remainder });
  }

  return { tldr, sections: ordered };
}

function joinBlocks(blocks) {
  return `${blocks
    .map((block) => String(block || '').replace(/\s+$/, ''))
    .filter((block) => block.trim().length)
    .join('\n\n')}\n`;
}

const TRANSCRIPT_COMMENT =
  '<!-- verbatim cleaned transcript — full word-for-word record of the meeting -->';

/**
 * Render a meeting note body in canonical order.
 *
 * @param {object} args
 * @param {string} args.title
 * @param {string} args.summary     summary markdown (any supported heading set)
 * @param {'zh'|'en'} [args.language] heading language (defaults to Chinese)
 * @param {string} [args.zhSection] rendered `## 中文总结` body, if any
 * @param {string} [args.attendeesBlock] bullet block for the attendee section
 * @param {string} args.transcript
 * @returns {string}
 */
export function renderMeetingBody({
  title,
  summary,
  language = 'zh',
  zhSection = '',
  attendeesBlock = '',
  transcript = '',
  sectionOverrides = {},
}) {
  const { tldr, sections } = normalizeNoteSections(
    summary,
    MEETING_BODY_SECTIONS,
  );
  const localized = localizeSections(sections, MEETING_BODY_SECTIONS, language);
  const byKey = new Map(
    MEETING_BODY_SECTIONS.map((section) => [section.heading, section]),
  );
  const colon = COLONS[language] || COLONS.zh;
  const blocks = [title ? `# ${title}` : ''];
  if (tldr)
    blocks.push(
      `> **${TLDR_LABELS.meeting[language] || TLDR_LABELS.meeting.zh}**${colon}${tldr}`,
    );
  const overrides = sectionOverrides || {};
  localized.forEach((section, index) => {
    const key = sections[index].heading;
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      const override = String(overrides[key] || '').trim();
      if (override) blocks.push(`## ${section.heading}\n${override}`);
      return;
    }
    blocks.push(`## ${section.heading}\n${section.body}`);
  });
  // An override can also introduce a section the summary omitted.
  for (const [key, body] of Object.entries(overrides)) {
    if (sections.some((section) => section.heading === key)) continue;
    const text = String(body || '').trim();
    const definition = byKey.get(key);
    const heading = definition ? headingFor(definition, language) : key;
    if (text) blocks.push(`## ${heading}\n${text}`);
  }
  if (zhSection && zhSection.trim()) {
    blocks.push(`## 中文总结\n${zhSection.trim()}`);
  }
  if (attendeesBlock && attendeesBlock.trim()) {
    blocks.push(
      `## ${language === 'en' ? 'Attendees' : '参会人'}\n${attendeesBlock.trim()}`,
    );
  }
  blocks.push(
    `## Transcript\n${TRANSCRIPT_COMMENT}\n${String(transcript).trim()}`,
  );
  return joinBlocks(blocks);
}

/**
 * Render a class-summary body in canonical order. A legacy note that still
 * carries both a Chinese and an English summary keeps the Chinese one as the
 * body and the English original as `## 原文摘要 (EN)` right before the
 * transcript; the pipeline only passes `originalSection` when the two differ.
 *
 * @param {object} args
 * @param {string} args.title
 * @param {string} args.summary
 * @param {string} [args.originalSection]
 * @param {string} args.transcript
 * @returns {string}
 */
export function renderCourseBody({
  title,
  summary,
  language = 'zh',
  originalSection = '',
  transcript = '',
}) {
  const { tldr, sections } = normalizeNoteSections(
    summary,
    COURSE_BODY_SECTIONS,
  );
  const localized = localizeSections(sections, COURSE_BODY_SECTIONS, language);
  const colon = COLONS[language] || COLONS.zh;
  const blocks = [title ? `# ${title}` : ''];
  if (tldr) {
    blocks.push(
      `> **${TLDR_LABELS.course[language] || TLDR_LABELS.course.zh}**${colon}${tldr}`,
    );
  }
  for (const section of localized) {
    blocks.push(`## ${section.heading}\n${section.body}`);
  }
  if (originalSection && originalSection.trim()) {
    blocks.push(`## 原文摘要 (EN)\n${originalSection.trim()}`);
  }
  blocks.push(
    `## Transcript\n<!-- verbatim cleaned transcript — full word-for-word record of the class -->\n${String(
      transcript,
    ).trim()}`,
  );
  return joinBlocks(blocks);
}

/**
 * Body of a meeting section as markdown, or '' when absent. Used by the
 * assembler to derive frontmatter fields from the canonical sections rather
 * than re-parsing the model output.
 */
export function sectionBody(markdown, schema, heading) {
  const { sections } = normalizeNoteSections(markdown, schema);
  return sections.find((section) => section.heading === heading)?.body || '';
}
