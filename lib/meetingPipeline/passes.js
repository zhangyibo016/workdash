import matter from 'gray-matter';
import config from '@/lib/config';
import { DEFAULT_MEETING_TYPE, MEETING_TYPES } from '@/lib/domain';
import {
  complete,
  completeLight,
  thinkingForMechanicalPass,
  thinkingForSummaryPass,
} from './llm';
import {
  analysisAttendees,
  analysisProject,
  analysisArea,
  resolveEntityName,
} from './analysis';
import { classifyMeetingNote } from './taxonomy';
import {
  MEETING_BODY_SECTIONS,
  normalizeNoteSections,
  renderMeetingBody,
  renderCourseBody,
  sectionBody,
} from './noteStructure';
import { toDateStr } from '@/lib/dates';

export { DEFAULT_MEETING_TYPE, MEETING_TYPES } from '@/lib/domain';
export const KNOWN_PEOPLE = config.meetingKnownPeople;
const MEETING_TYPE_SCHEMA = MEETING_TYPES.join('|');
const SINGLE_CALL_TRANSCRIPT_LIMIT = 2500;
const CLEAN_CHUNK_CHARS = 2500;
const MIN_CLEAN_CHUNK_CHARS = 600;
const CLEAN_CHUNK_MAX_TOKENS = 32000;
const SUMMARY_CHUNK_CHARS = 10000;
const METADATA_PREVIEW_EDGE_CHARS = 1500;

function isoDate(value) {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) return toDateStr(new Date());
  return toDateStr(date);
}

function dateFromFilename(sourceName) {
  const name = String(sourceName || '');
  const candidates = [];
  const ymd = /\b(20\d{2})([-_.])(0?[1-9]|1[0-2])\2(0?[1-9]|[12]\d|3[01])\b/g;
  const mdy = /\b(0?[1-9]|1[0-2])([-_.])(0?[1-9]|[12]\d|3[01])\2(20\d{2})\b/g;

  for (const match of name.matchAll(ymd)) {
    candidates.push({
      index: match.index,
      year: match[1],
      month: match[3],
      day: match[4],
    });
  }

  for (const match of name.matchAll(mdy)) {
    candidates.push({
      index: match.index,
      year: match[4],
      month: match[1],
      day: match[3],
    });
  }

  candidates.sort((a, b) => a.index - b.index);

  for (const candidate of candidates) {
    const date = `${candidate.year}-${candidate.month.padStart(2, '0')}-${candidate.day.padStart(2, '0')}`;
    const parsed = new Date(`${date}T00:00:00Z`);
    if (
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === date &&
      parsed.getTime() <= Date.now() + 24 * 60 * 60 * 1000
    ) {
      return date;
    }
  }

  return null;
}

function stripMetaBlock(text) {
  return text.replace(/<!--\s*meeting-meta[\s\S]*?-->\s*/i, '').trim();
}

function safeMeetingTypeForFilename(type) {
  return String(type || DEFAULT_MEETING_TYPE)
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeEnglishTopic(value, sourceName = 'Meeting Notes') {
  const fallback = sourceName.replace(/\.[^.]+$/, '') || 'Meeting Notes';
  const ascii = String(value || fallback)
    .normalize('NFKD')
    .replace(/[^\x00-\x7F]/g, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return ascii.slice(0, 80) || 'Meeting Notes';
}

export function parsePass1Output(
  text,
  sourceName = 'Meeting Audio',
  uploadDate = new Date(),
  options = {},
) {
  const subject = typeof options?.subject === 'string' ? options.subject : null;
  const match = text.match(/<!--\s*meeting-meta\s*([\s\S]*?)\s*-->/i);
  let metadata = {};
  if (match) {
    try {
      metadata = JSON.parse(match[1].trim());
    } catch {
      metadata = {};
    }
  }

  const date = dateFromFilename(sourceName) || isoDate(uploadDate);
  const type = MEETING_TYPES.includes(metadata.type)
    ? metadata.type
    : DEFAULT_MEETING_TYPE;
  const preferredTopic = String(options?.preferredTopic || '').trim();
  const rawTopic = String(metadata.topic || '').trim();
  // A calendar event title or user-edited hint outranks the model's own topic.
  const topic =
    preferredTopic ||
    rawTopic ||
    sourceName.replace(/\.[^.]+$/, '') ||
    (subject ? '课程笔记' : 'Meeting Notes');

  return {
    metadata: {
      date,
      type,
      topic,
      attendees: Array.isArray(metadata.attendees) ? metadata.attendees : [],
      project: typeof metadata.project === 'string' ? metadata.project : '',
      area: typeof metadata.area === 'string' ? metadata.area : '',
      tags: Array.isArray(metadata.tags) ? metadata.tags : [],
      filename: `${date} - ${topic}.md`,
    },
    cleanedTranscript: stripModelNoise(stripMetaBlock(text)),
  };
}

function contextList(values) {
  return values?.length ? values.join(', ') : '(none found)';
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export function stripModelNoise(text) {
  const value = String(text || '');
  const withoutJsonLines = value
    .split('\n')
    .filter((line) => !/^\s*"[^"]+"\s*:\s*\[[^\]]*\]\s*$/.test(line))
    .join('\n');
  const withoutAdvisorBlocks = withoutJsonLines
    .replace(
      /\[[^\]]*advisor[^\]]*\][\s\S]*?\[[^\]]*end\s+of\s+advisor[^\]]*\]/gi,
      '',
    )
    .replace(
      /\[[^\]]*review[^\]]*\][\s\S]*?\[[^\]]*end\s+of\s+review[^\]]*\]/gi,
      '',
    )
    .replace(
      /\[[^\]]*consultation[^\]]*\][\s\S]*?\[[^\]]*end\s+of\s+consultation[^\]]*\]/gi,
      '',
    );
  const withoutJsonBlock = withoutAdvisorBlocks
    .replace(/```json[\s\S]*?```/gi, '')
    .replace(/```[\s\S]*?```/g, '');
  const withoutBracketNoise = withoutJsonBlock
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\[\s*\]/g, '');
  return withoutBracketNoise.replace(/\n{3,}/g, '\n\n').trim();
}

export function isRetryableCleanError(error) {
  const message = errorMessage(error);
  return (
    message.includes('reasoning only') ||
    message.includes('missing message content') ||
    message.includes('UND_ERR_HEADERS_TIMEOUT') ||
    message.includes('timed out waiting for response headers') ||
    /\bLLM HTTP (429|5\d\d)\b/.test(message) ||
    message.includes('"code":"1305"') ||
    message.toLowerCase().includes('overloaded')
  );
}

/**
 * The chunked clean pass occasionally returns an LLM meta-note (e.g.
 * "（无实际语音内容，仅含元数据，已省略。）") in place of a chunk that begins
 * with recording metadata. Strip those lines so the verbatim Transcript stays
 * clean; a raw chunk is always better than a misleading placeholder.
 */
export function stripCleanMetaNotes(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      if (
        /^[（(]?(无实际语音内容|仅含元数据|没有可用的语音内容|no( actual)? speech|metadata only)/i.test(
          trimmed,
        )
      ) {
        return false;
      }
      return true;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

function splitText(text, maxChars) {
  const paragraphs = String(text || '').split(/\n{2,}/);
  const chunks = [];
  let current = '';

  for (const paragraph of paragraphs) {
    const next = current ? `${current}\n\n${paragraph}` : paragraph;
    if (next.length <= maxChars) {
      current = next;
      continue;
    }
    if (current) chunks.push(current);
    if (paragraph.length <= maxChars) {
      current = paragraph;
      continue;
    }
    for (let start = 0; start < paragraph.length; start += maxChars) {
      chunks.push(paragraph.slice(start, start + maxChars));
    }
    current = '';
  }

  if (current) chunks.push(current);
  return chunks.filter((chunk) => chunk.trim());
}

function transcriptPreview(text) {
  const value = String(text || '');
  const maxPreviewChars = METADATA_PREVIEW_EDGE_CHARS * 2;
  if (value.length <= maxPreviewChars) return value;
  return `${value.slice(0, METADATA_PREVIEW_EDGE_CHARS)}\n\n[...middle omitted for metadata extraction...]\n\n${value.slice(-METADATA_PREVIEW_EDGE_CHARS)}`;
}

function metadataPrompt({
  sourceName,
  uploadDate,
  vaultContext,
  rawTranscript,
  participantsContext,
  calendarContext,
}) {
  return `Source audio filename: ${sourceName || 'unknown'}
Upload date: ${isoDate(uploadDate)}

Meetings SOP excerpt:
${vaultContext?.meetingsSop || '(SOP not mounted; use built-in meeting schema)'}

Meeting template:
${vaultContext?.meetingTemplate || '(template not mounted)'}

Existing People notes:
${contextList(vaultContext?.people)}

Existing Project notes:
${contextList(vaultContext?.projects)}

Existing Area notes:
${contextList(vaultContext?.areas)}
${participantsContext ? `\n${participantsContext}\n` : ''}${calendarContext ? `\nCalendar context (reference only; never copy into the transcript):\n${calendarContext}\n` : ''}
ASR transcript excerpt:

${transcriptPreview(rawTranscript)}`;
}

function metadataBlockInstructions(preferredTopic = '') {
  return `Output one metadata block exactly in this form:
<!-- meeting-meta
{"type":"${MEETING_TYPE_SCHEMA}","topic":"5-8 word English topic","attendees":["existing People note name"],"project":"existing Project note name or empty","area":"existing Area note name or empty","tags":["type/meeting","domain/..."]}
-->

Metadata rules:
- Do not output a date. The system sets the date from the audio filename or upload date.
- The topic must be concise, filename-safe, and semantically specific. Write it in the transcript's dominant language (Chinese recording → Chinese topic); keep proper nouns and product names in their original form.${preferredTopic ? `\n- The recording is linked to this calendar event; use "${preferredTopic}" as the topic unless the transcript clearly shows it is a different meeting.` : ''}
- attendees lists only people who actually take part in the meeting (they speak, or the transcript explicitly lists them as present). A person who is merely mentioned (e.g. "Bob said…") is not an attendee. Use an empty array when unsure.
- Attendees/project/area should use exact existing Obsidian note names from the provided vault context when relevant.
- Do not invent People/Project/Area note names. Use an empty string/array when no exact match is clear.
- This is a short extraction task; keep any internal reasoning minimal and output only the requested metadata block.`;
}

function cleanTranscriptRules() {
  return `This is a verbatim cleaning pass, not a summarization pass. Every substantive word spoken must stay in the output.
This is a mechanical formatting task; keep any internal reasoning brief and proceed directly to the cleaned transcript.

Apply only these fixes:
- Correct obvious ASR errors from context.
- Add punctuation and paragraph breaks.
- Remove only pure filler such as repeated "那个那个", "然后然后", "uh uh", "um".
- Normalize speaker labels when a speaker is identifiable.
- Keep existing speaker prefixes such as "李四：" or "说话人1：" exactly as given; do not delete or renumber them. Only replace a generic label with a real name when the transcript itself makes the name explicit.
- Put each speaker turn on its own paragraph.

Never include planning text, meta commentary, instructions, or notes about the task itself.

Do NOT summarize, condense, paraphrase, restructure into topical sections, omit side comments, or replace speech with descriptions.`;
}

export async function extractMetadataOnly(
  rawTranscript,
  sourceName,
  {
    uploadDate,
    vaultContext,
    participantsContext,
    calendarContext,
    preferredTopic,
  } = {},
) {
  const system = `Extract metadata for a permanent Obsidian meeting note.

Output only the metadata block. ${metadataBlockInstructions(preferredTopic)}

Never include planning text, meta commentary, or notes about the task itself.`;

  try {
    return await complete({
      system,
      user: metadataPrompt({
        sourceName,
        uploadDate,
        vaultContext,
        rawTranscript,
        participantsContext,
        calendarContext,
      }),
      maxTokens: 8000,
      temperature: 0.1,
      thinking: thinkingForMechanicalPass(),
    });
  } catch (error) {
    throw new Error(`metadata extraction: ${errorMessage(error)}`);
  }
}

async function cleanTranscriptChunk(chunk, index, total) {
  const system = `You are cleaning chunk ${index + 1} of ${total} from an ASR transcript for a permanent Obsidian meeting note.

${cleanTranscriptRules()}
Do NOT output metadata. Output only the cleaned transcript chunk.`;

  try {
    return await complete({
      system,
      user: `Raw ASR transcript chunk ${index + 1}/${total}:\n\n${chunk}`,
      maxTokens: CLEAN_CHUNK_MAX_TOKENS,
      temperature: 0.1,
      thinking: thinkingForMechanicalPass(),
    });
  } catch (error) {
    throw new Error(`chunk ${index + 1}/${total}: ${errorMessage(error)}`);
  }
}

async function cleanTranscriptChunkAdaptive(
  chunk,
  label,
  { onProgress, depth = 0 } = {},
) {
  try {
    return await cleanTranscriptChunk(chunk, label.index, label.total);
  } catch (error) {
    if (!isRetryableCleanError(error)) throw error;

    if (chunk.length <= MIN_CLEAN_CHUNK_CHARS) {
      // A raw ASR fragment is better than failing the whole meeting note after repeated provider pathologies.
      return chunk.trim();
    }

    const subchunks = splitText(chunk, Math.ceil(chunk.length / 2));
    if (subchunks.length <= 1) throw error;

    const cleanedSubchunks = [];
    for (let subIndex = 0; subIndex < subchunks.length; subIndex += 1) {
      await onProgress?.(
        `clean_chunk_${label.index + 1}_of_${label.total}_retry_${depth + 1}_${subIndex + 1}_of_${subchunks.length}`,
      );
      cleanedSubchunks.push(
        await cleanTranscriptChunkAdaptive(
          subchunks[subIndex],
          {
            index: subIndex,
            total: subchunks.length,
          },
          {
            onProgress,
            depth: depth + 1,
          },
        ),
      );
    }
    return cleanedSubchunks.join('\n\n');
  }
}

export async function runPass1Clean(
  rawTranscript,
  sourceName,
  {
    uploadDate,
    vaultContext,
    onProgress,
    participantsContext,
    subject,
    calendarContext,
    preferredTopic,
  } = {},
) {
  if (rawTranscript.length > SINGLE_CALL_TRANSCRIPT_LIMIT) {
    await onProgress?.('clean_metadata');
    const metadata = await extractMetadataOnly(rawTranscript, sourceName, {
      uploadDate,
      vaultContext,
      participantsContext,
      calendarContext,
      preferredTopic,
    });
    const chunks = splitText(rawTranscript, CLEAN_CHUNK_CHARS);
    const cleanedChunks = [];
    for (let index = 0; index < chunks.length; index += 1) {
      await onProgress?.(`clean_chunk_${index + 1}_of_${chunks.length}`);
      cleanedChunks.push(
        await cleanTranscriptChunkAdaptive(
          chunks[index],
          {
            index,
            total: chunks.length,
          },
          { onProgress },
        ),
      );
    }
    return parsePass1Output(
      `${metadata}\n\n${stripCleanMetaNotes(cleanedChunks.join('\n\n'))}`,
      sourceName,
      uploadDate,
      { preferredTopic },
    );
  }

  const system = `You are cleaning an ASR transcript for a permanent Obsidian meeting note.

${calendarContext ? `Calendar context (reference only; use it to resolve names and the meeting identity, never copy it into the transcript):\n${calendarContext}\n` : ''}
${cleanTranscriptRules()}

At the very top, ${metadataBlockInstructions(preferredTopic)}
Then output the full cleaned transcript.
`;

  const user = metadataPrompt({
    sourceName,
    uploadDate,
    vaultContext,
    rawTranscript,
    participantsContext,
    calendarContext,
  });

  const output = await complete({
    system,
    user,
    maxTokens: 24000,
    temperature: 0.1,
    thinking: thinkingForMechanicalPass(),
  });
  return parsePass1Output(output, sourceName, uploadDate, { preferredTopic });
}

export async function runPass2Zh(
  cleanedTranscript,
  { supplementaryContext, onProgress } = {},
) {
  const fullText = supplementaryContext
    ? `${cleanedTranscript}\n\n--- Supplementary Materials ---\n${supplementaryContext}`
    : cleanedTranscript;

  if (fullText.length > SUMMARY_CHUNK_CHARS) {
    const chunks = splitText(fullText, SUMMARY_CHUNK_CHARS);
    const partials = [];
    for (let index = 0; index < chunks.length; index += 1) {
      await onProgress?.(`summary_zh_chunk_${index + 1}_of_${chunks.length}`);
      partials.push(
        await complete({
          system: `Write a detailed Chinese partial summary for transcript chunk ${index + 1} of ${chunks.length}. Preserve concrete names, numbers, decisions, action items, risks, and unresolved questions. Do not invent anything.`,
          user: `Cleaned transcript chunk ${index + 1}/${chunks.length}:\n\n${chunks[index]}`,
          maxTokens: 6000,
          temperature: 0.2,
        }),
      );
    }
    await onProgress?.('summary_zh_synthesize');
    return complete({
      system: `Synthesize these Chinese partial meeting summaries into one comprehensive Chinese-language meeting summary.

Mandatory sections:
- 会议背景与目的
- 核心讨论要点（按主题分段）
- 主要决定
- 行动项目与负责人
- 待跟进事项

Deduplicate repeated points, but do not omit concrete decisions, action items, names, numbers, or risks.`,
      user: `Partial summaries:\n\n${partials.map((partial, index) => `## Part ${index + 1}\n${partial}`).join('\n\n')}`,
      maxTokens: 10000,
      temperature: 0.2,
    });
  }

  const system = `Write a comprehensive Chinese-language summary of a meeting from a cleaned transcript.

Mandatory sections:
- 会议背景与目的
- 核心讨论要点（按主题分段）
- 主要决定
- 行动项目与负责人
- 待跟进事项

Length should match the depth of the meeting. Do not truncate. This must be standalone and readable for someone who was not present.`;

  return complete({
    system,
    user: `Cleaned transcript:\n\n${fullText}`,
    maxTokens: 10000,
    temperature: 0.2,
  });
}

/**
 * Translate a non-Chinese summary into the Chinese 中文总结 on the light model
 * tier. The strong analysis stage owns semantics; this is a pure rendering
 * transform. Failures degrade to an empty string (the note keeps its original
 * summary) rather than failing the meeting.
 */
export async function runPassTranslateZh(summaryEn) {
  const text = String(summaryEn || '').trim();
  if (!text) return '';
  try {
    const translated = await completeLight({
      system: `Translate this meeting summary into Simplified Chinese for a permanent note.

Rules:
- Preserve all markdown structure exactly (## / ### headings, bullets, tables, task checkboxes).
- Preserve names, numbers, dates, and [[wikilinks]] verbatim.
- Translate faithfully — do not add, omit, or reinterpret content.
- Return only the Chinese markdown.
- Do not include planning text, meta commentary, or instructions.`,
      user: text,
      maxTokens: 16000,
      temperature: 0.2,
    });
    return stripModelNoise(translated.trim());
  } catch (error) {
    console.error(
      '[meeting-pipeline] ZH translation failed; note keeps English summary only',
      error,
    );
    return '';
  }
}

/**
 * Mandatory sections for course-mode (class-summary) notes. The headings are
 * fixed Chinese scaffolding; the content under each heading is written in the
 * lecture's dominant language. `noteStructure.js` owns the canonical order and
 * drops any section that ends up empty.
 */
const COURSE_SUMMARY_SECTIONS = `Output the note body in exactly this structure. Write the headings exactly as shown, in Chinese; write the content under each heading in the lecture's dominant language. Start with the one-line blockquote, then the sections.

> **本课一句话**：[one sentence, max 60 characters/words, stating what this lecture moved forward]

## 本课定位
三段各 1-2 句：**承接**上一节留下的问题或未讲完的点；**本节**解决了什么、引入了什么；**留下**了什么（指向「待深挖」）。

## 知识地图
A markdown table with exactly these columns: 概念 | 一句话定义 | 类型 | 前置
One row per concept taught. Order rows by dependency (prerequisite first), not by lecture order. 类型 is one of 新 / 复习 / 了解 ("了解" only when the teacher explicitly said it is background only). 前置 lists the prerequisite concept names, or — when none.

## 逐概念详解
One ### subsection per concept, in the same order as the knowledge map, titled \`### 概念名（English）\`. Under each, use these bold labels in this order (omit only what the lecture truly did not cover):
- **定义**：one standalone sentence that makes sense on its own.
- **直觉/比喻**：the teacher's own metaphor or framing when available.
- **公式/例子**：the core formula in LaTeX, or a concrete worked example with numbers.
- **易错**：mistakes, caveats, or contrasts the teacher pointed out.
- **关联**：→ depends on … / used by …
Never explain the same concept in two sections.

## 公式与方法
A table with exactly these columns: 公式 | 含义 | 适用条件
Then worked examples with the exact numbers and steps used in class. Do not repeat formulas that are already fully worked out inside 逐概念详解.

## 考点与老师强调
Only points the teacher marked as exam- or homework-relevant, repeated at least twice, or introduced with 注意 / 记住 / 特别提醒. One bullet per point, at most 10 bullets. Do not restate definitions — point to the concept section instead (e.g. → 逐概念详解/随机特征实验).

## 待深挖
Questions raised but left unanswered, or topics worth further study. Omit this whole section when there is nothing.

Homework and assignment details live in 云谷, not in this note: never add a 作业 section even when the teacher mentions deadlines or deliverables. Keep exam-relevant reminders under 考点与老师强调.

This note replaces rewatching the recording: it must carry the lecture's full informational payload, not a digest of it. Do not invent content, and do not add any other top-level section.`;

/**
 * Mandatory sections for meeting notes. Same rationale as the course schema:
 * fixed Chinese headings, content in the meeting's dominant language, canonical
 * order enforced at assembly time.
 */
const MEETING_SUMMARY_SECTIONS = `Output the note body in exactly this structure. Write the headings exactly as shown, in Chinese; write the content under each heading in the meeting's dominant language. Start with the one-line blockquote, then the sections.

> **一句话结论**：[one sentence, max 60 characters/words: what the meeting finally decided or how far it got]

## 会议目标
2-3 句：为什么开这次会、原本要解决什么。不写讨论过程，不写结论。

## 结论
Numbered bullets \`C1…Cn\`. Each bullet is one bolded conclusion followed by one indented 依据 line:
- **C1 一句话结论。**
  依据：who proposed it / what evidence was given.
Only include conclusions the meeting actually reached. Anything discussed but undecided belongs in 分歧与未决 instead. Each conclusion appears exactly once.

## 行动项
Group by owner with \`### @姓名\` subsections, then one bullet per task:
- 事项 — 截止/时点 — ← C1 — 前置依赖
Use 未指派 when nobody was named; never guess an owner. Do not repeat an action as prose anywhere else.

## 分歧与未决
Numbered bullets \`D1…Dn\`. Each states: 分歧点 / 各方立场 / 当前状态 / 下次如何解决. This is the only section where "no conclusion yet" is allowed.

## 待核实
One ⚠ bullet per item: guesses, misheard names, ambiguous numbers, obviously garbled quotes. Say who should confirm it and how. Omit the section when there is nothing.

## 讨论详情
One ### subsection per major topic, in the order the meeting actually progressed. Each subsection has three layers in this order:
- **结论**：the conclusion reached (→ C1), or 未形成结论（→ D1）.
- **论据**：3-6 bullets, one fact or position each, naming who said it.
- **原话**：at most 2 short verbatim quotes (≤30 characters/words each), formatted as \`> "…" — 姓名\`.
Never repeat the full text of 结论 or 行动项 here, and never write unowned narrative paragraphs.

Do not invent content, and do not add any other top-level section. Skip any section that would be empty.`;

/** English-heading variant, used when the meeting is not in Chinese. */
const MEETING_SUMMARY_SECTIONS_EN = `Output the note body in exactly this structure. Write the headings exactly as shown, in English; write the content under each heading in the meeting's dominant language. Start with the one-line blockquote.

> **TL;DR**: [one sentence, max 60 words: what the meeting finally decided or how far it got]

## Meeting Goal
2-3 sentences: why this meeting happened and what it was meant to resolve. No discussion process, no conclusions.

## Decisions
Numbered bullets \`C1…Cn\`. Each bullet is one bolded conclusion followed by one indented Rationale line:
- **C1 one-line conclusion.**
  Rationale: who proposed it / what evidence was given.
Only include conclusions the meeting actually reached. Anything discussed but undecided belongs in Open Questions instead. Each conclusion appears exactly once.

## Action Items
Group by owner with \`### @Name\` subsections, then one bullet per task:
- task — due/timeframe — ← C1 — dependency
Use "unassigned" when nobody was named; never guess an owner. Do not repeat an action as prose anywhere else.

## Open Questions
Numbered bullets \`D1…Dn\`. Each states: disagreement / positions / current status / how to resolve next. This is the only section where "no conclusion yet" is allowed.

## To Verify
One ⚠ bullet per item: guesses, misheard names, ambiguous numbers, obviously garbled quotes. Say who should confirm it and how. Omit the section when there is nothing.

## Discussion
One ### subsection per major topic, in the order the meeting actually progressed. Each subsection has three layers in this order:
- **Conclusion**: the conclusion reached (→ C1), or No conclusion yet (→ D1).
- **Evidence**: 3-6 bullets, one fact or position each, naming who said it.
- **Quotes**: at most 2 short verbatim quotes (≤30 words each), formatted as \`> "…" — Name\`.
Never repeat the full text of Decisions or Action Items here, and never write unowned narrative paragraphs.

Do not invent content, and do not add any other top-level section. Skip any section that would be empty.`;

function courseSummarySections(language) {
  return language === 'en'
    ? COURSE_SUMMARY_SECTIONS_EN
    : COURSE_SUMMARY_SECTIONS;
}

function meetingSummarySections(language) {
  return language === 'en'
    ? MEETING_SUMMARY_SECTIONS_EN
    : MEETING_SUMMARY_SECTIONS;
}

/** Section heading/summary language for a recording language. */
function headingLanguage(language) {
  return language === 'en' ? 'en' : 'zh';
}

/** English-heading variant, used when the recording is not Chinese. */
const COURSE_SUMMARY_SECTIONS_EN = `Output the note body in exactly this structure. Write the headings exactly as shown, in English; write the content under each heading in the lecture's dominant language. Start with the one-line blockquote, then the sections.

> **In one sentence**: [one sentence, max 60 words, stating what this lecture moved forward]

## Lecture Overview
Three short parts: **From** — the questions or unfinished points the previous lecture left; **This lecture** — what it resolved and introduced; **Left open** — what remains (points to Further Study).

## Knowledge Map
A markdown table with exactly these columns: Concept | One-line definition | Type | Prerequisite
One row per concept taught. Order rows by dependency (prerequisite first), not by lecture order. Type is one of New / Review / Background ("Background" only when the teacher explicitly said it is for awareness only). Prerequisite lists prerequisite concept names, or — when none.

## Key Concepts
One ### subsection per concept, in the same order as the knowledge map, titled \`### Concept name\`. Under each, use these bold labels in this order (omit only what the lecture truly did not cover):
- **Definition**: one standalone sentence that makes sense on its own.
- **Intuition**: the teacher's own metaphor or framing when available.
- **Formula/Example**: the core formula in LaTeX, or a concrete worked example with numbers.
- **Pitfall**: mistakes, caveats, or contrasts the teacher pointed out.
- **Links**: → depends on … / used by …
Never explain the same concept in two sections.

## Methods & Formulas
A table with exactly these columns: Formula | Meaning | When it applies
Then worked examples with the exact numbers and steps used in class. Do not repeat formulas already fully worked out inside Key Concepts.

## Key Takeaways
Only points the teacher marked as exam- or homework-relevant, repeated at least twice, or introduced with "note", "remember", or "pay attention". One bullet per point, at most 10 bullets. Do not restate definitions — point to the concept section instead (e.g. → Key Concepts/Random feature experiment).

## Further Study
Questions raised but left unanswered, or topics worth further study. Omit this whole section when there is nothing.

Homework and assignment details live in 云谷, not in this note: never add a Homework section even when the teacher mentions deadlines or deliverables. Keep exam-relevant reminders under Key Takeaways.

This note replaces rewatching the recording: it must carry the lecture's full informational payload, not a digest of it. Do not invent content, and do not add any other top-level section.`;

export async function runPass3En(
  cleanedTranscript,
  {
    supplementaryContext,
    participantsContext,
    calendarContext,
    onProgress,
    subject,
    language,
  } = {},
) {
  const outputLanguage = language || detectTextLanguage(cleanedTranscript);
  const languageDirective = summaryLanguageDirective(outputLanguage);
  // Section headings follow the note's language: an English recording gets
  // English headings, a Chinese one gets Chinese headings.
  const courseSections = courseSummarySections(outputLanguage);
  const meetingSections = meetingSummarySections(outputLanguage);
  const contextBlocks = [
    calendarContext
      ? `--- Calendar Context (reference only; the transcript is authoritative) ---\n${calendarContext}`
      : '',
    supplementaryContext
      ? `--- Supplementary Materials ---\n${supplementaryContext}`
      : '',
    participantsContext
      ? `--- Organizer-provided Participants Hints ---\n${participantsContext}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const fullText = contextBlocks
    ? `${cleanedTranscript}\n\n${contextBlocks}`
    : cleanedTranscript;

  const courseMode = typeof subject === 'string' && subject.trim().length > 0;
  const clean = (text) => stripModelNoise(text);

  if (fullText.length > SUMMARY_CHUNK_CHARS) {
    const chunks = splitText(fullText, SUMMARY_CHUNK_CHARS);
    const partials = [];
    for (let index = 0; index < chunks.length; index += 1) {
      await onProgress?.(`summary_en_chunk_${index + 1}_of_${chunks.length}`);
      partials.push(
        await complete({
          system: courseMode
            ? `Write a detailed partial study note for transcript chunk ${index + 1} of ${chunks.length}. Cover every concept, definition, method, formula, worked example, and assignment in this chunk, preserving the teacher's exact framing and reasoning. ${languageDirective} Do not invent anything. Do not include planning text, meta commentary, or instructions.`
            : `Write a detailed partial summary for transcript chunk ${index + 1} of ${chunks.length}. Preserve concrete names, numbers, decisions, action items, risks, and unresolved questions. ${languageDirective} Do not invent anything.`,
          user: `Cleaned transcript chunk ${index + 1}/${chunks.length}:\n\n${chunks[index]}`,
          // Reasoning tokens come out of the same budget as the answer. The
          // old 8000 cap was reached exactly on long chunks, so the partial
          // summary was silently truncated; the cap is a ceiling, not a spend.
          maxTokens: 16000,
          temperature: 0.2,
          thinking: thinkingForSummaryPass(),
        }),
      );
    }
    await onProgress?.('summary_en_synthesize');
    const synthesized = await complete({
      system: courseMode
        ? `Synthesize these partial study notes into one complete study note for the whole lecture. The reader must be able to study from this note instead of rewatching the recording.

${languageDirective}

${courseSections}

Deduplicate repeated points, but do not omit any concept, example, formula, number, or assignment from the partial notes. Do not include planning text, meta commentary, or instructions.`
        : `Synthesize these partial meeting summaries into one comprehensive meeting summary.

${languageDirective}

${meetingSections}

Deduplicate repeated points, but do not omit concrete decisions, action items, names, numbers, or risks.`,
      user: `Partial summaries:\n\n${partials.map((partial, index) => `## Part ${index + 1}\n${partial}`).join('\n\n')}`,
      maxTokens: 24000,
      temperature: 0.2,
      thinking: thinkingForSummaryPass(),
    });
    return clean(synthesized);
  }

  const system = courseMode
    ? `You are writing a detailed study note from a cleaned lecture transcript. The reader must be able to study from this note instead of rewatching the recording.

${languageDirective}

${courseSections}

Detail policy: length must be proportional to the density of the lecture. Do not summarize away detail — preserve every concept, example, number, and assignment. Do not include planning text, meta commentary, or instructions.`
    : `Write a comprehensive summary of a meeting from a cleaned transcript.

${languageDirective}

${meetingSections}

The summary must capture names, numbers, proposals, decisions, and action items.`;

  const output = await complete({
    system,
    user: `Cleaned transcript:\n\n${fullText}`,
    maxTokens: 24000,
    temperature: 0.2,
    thinking: thinkingForSummaryPass(),
  });
  return clean(output);
}

function extractSection(markdown, heading) {
  const lines = markdown.split('\n');
  const headingPattern = new RegExp(
    `^##\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`,
    'i',
  );
  const start = lines.findIndex((line) => headingPattern.test(line.trim()));
  if (start === -1) return '';

  const section = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s+/.test(line.trim())) break;
    section.push(line);
  }
  return section.join('\n').trim();
}

function bulletLines(section) {
  return section
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[-*]\s+/.test(line) || /^-\s+\[[ x]\]/i.test(line))
    .map((line) => line.replace(/^[-*]\s+/, '- '));
}

export function normalizeActionItemText(item) {
  return String(item || '')
    .replace(/^-\s+\[[ x]\]\s*/i, '')
    .replace(/^-\s+/, '')
    .trim();
}

export function parseActionItems(summaryEn) {
  const canonical = sectionBody(summaryEn, MEETING_BODY_SECTIONS, '行动项');
  if (canonical) return bulletLines(canonical);
  // Legacy summaries (pre-2026-12 restructure) still live in a few tests and
  // in the opencode contract's older agent prompts.
  return bulletLines(extractSection(summaryEn, 'Action Items'));
}

/**
 * Dominant language of a transcript or summary: 'zh' when Chinese characters
 * make up a meaningful share of the text, 'en' otherwise, 'und' for text with
 * neither. Callers use this to state the output language explicitly instead
 * of trusting the model to infer it from the transcript.
 */
export function detectTextLanguage(text) {
  const value = String(text || '');
  const cjk = (value.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || [])
    .length;
  const latin = (value.match(/[A-Za-z]/g) || []).length;
  if (!cjk && !latin) return 'und';
  // Chinese speech sprinkled with English product/technical terms is still a
  // Chinese transcript; a lone Chinese name in English prose is not.
  return cjk / (cjk + latin) >= 0.2 ? 'zh' : 'en';
}

/**
 * Heuristic language probe: true when the text is predominantly Chinese (see
 * detectTextLanguage). Used to skip the light-tier ZH translation for notes
 * already written in Chinese.
 */
export function isMostlyChinese(text) {
  return detectTextLanguage(text) === 'zh';
}

/**
 * Explicit output-language instruction for summary prompts. Models mirror the
 * English section headings unless told outright which language to write in,
 * so the transcript language is stated here rather than inferred per run.
 */
export function summaryLanguageDirective(language) {
  if (language === 'zh') {
    return 'Output language: Simplified Chinese (简体中文). The recording is predominantly Chinese, so write every summary paragraph, bullet, and decision in natural Simplified Chinese. Write the mandatory section headings in Chinese exactly as given, and keep technical terms, proper nouns, formulas, and short verbatim quotes in their original form.';
  }
  if (language === 'en') {
    return 'Output language: English. The recording is predominantly English, so write the summary content in English. Write the mandatory section headings in English exactly as given, and keep technical terms, proper nouns, formulas, and short verbatim quotes in their original form.';
  }
  return 'Output language: the dominant language of the recording. Write the summary content in that language — never force English. Write the mandatory section headings in the same language as the content, and keep technical terms, proper nouns, formulas, and short verbatim quotes in their original form.';
}

function exactMatches(candidates, names) {
  const available = new Map(
    (names || []).map((name) => [name.toLowerCase(), name]),
  );
  return [
    ...new Set(
      (candidates || [])
        .map((item) => available.get(String(item).toLowerCase()))
        .filter(Boolean),
    ),
  ];
}

function escapeRegex(value) {
  return String(value)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
}

/**
 * Fallback attendee resolution used only when neither the user nor the
 * whole-transcript analysis supplied a list.
 *
 * A name appearing in the transcript is evidence that the person was
 * *mentioned*, not that they attended. Inferring from mentions is how a
 * colleague discussed on a call ends up in `Attendees` (and then gets a
 * voiceprint prompt / backlink). Keep this fallback to the metadata pass's
 * explicit attendee list; free-form mentions are intentionally ignored.
 *
 * @param {object} metadata - provisional metadata from the preview pass
 * @param {object} vaultContext
 * @returns {string[]} canonical people-note names
 */
function inferAttendees(metadata, vaultContext) {
  return exactMatches(metadata.attendees, vaultContext?.people);
}

function wiki(name) {
  return name ? `[[${name}]]` : '';
}

function toFrontmatterArray(values) {
  return values.filter(Boolean).map(wiki);
}

function findExistingName(preferred, names, text, aliasMap) {
  const exact = exactMatches([preferred], names)[0];
  if (exact) return exact;
  // Honor aliases: if `preferred` (or the text) matches a known alias, resolve
  // to that alias's canonical note name.
  if (aliasMap && preferred) {
    const canonical = aliasMap[String(preferred).toLowerCase()];
    if (canonical && (names || []).includes(canonical)) return canonical;
  }
  const list = names || [];
  const direct = list.find((name) =>
    new RegExp(escapeRegex(name), 'i').test(text),
  );
  if (direct) return direct;
  if (aliasMap) {
    for (const [aliasLower, canonical] of Object.entries(aliasMap)) {
      if (
        list.includes(canonical) &&
        new RegExp(`\\b${escapeRegex(aliasLower)}\\b`, 'i').test(text)
      ) {
        return canonical;
      }
    }
  }
  return '';
}

/**
 * Resolve meeting attendees/project/area. Precedence rule: the persisted
 * whole-transcript analysis is authoritative; the preview-based metadata pass
 * and deterministic transcript inference are provisional/fallback.
 *  - authoritative populated → wins over provisional
 *  - authoritative missing + provisional populated → provisional fills
 *  - authoritative populated + provisional null → authoritative preserved
 */
function confirmedAttendeeNames(confirmedAttendees, vaultContext) {
  if (!Array.isArray(confirmedAttendees) || confirmedAttendees.length === 0) {
    return [];
  }
  const resolved = [];
  const seen = new Set();
  for (const raw of confirmedAttendees) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    // The prefill card only offers people-note names, but calendar display
    // names (e.g. "李四cicy") arrive as aliases. Resolve both to the canonical
    // filename; never write an unknown raw name into the meeting note.
    const canonical =
      resolveEntityName(name, 'person', vaultContext) ||
      exactMatches([name], vaultContext?.people || [])[0];
    if (!canonical || seen.has(canonical.toLowerCase())) continue;
    seen.add(canonical.toLowerCase());
    resolved.push(canonical);
  }
  return resolved;
}

export function buildMeetingContext({
  metadata,
  cleanedTranscript,
  summaryEn,
  vaultContext,
  analysis,
  confirmedAttendees,
}) {
  const attendeesLocked = Array.isArray(confirmedAttendees);
  const lockedAttendees = confirmedAttendeeNames(
    confirmedAttendees,
    vaultContext,
  );
  const authoritativeAttendees = analysisAttendees(analysis);
  const attendees = attendeesLocked
    ? lockedAttendees
    : authoritativeAttendees.length
      ? authoritativeAttendees
      : inferAttendees(metadata, vaultContext);
  const project =
    analysisProject(analysis) ||
    findExistingName(
      metadata.project,
      vaultContext?.projects,
      `${cleanedTranscript}\n${summaryEn}`,
      vaultContext?.projectsAliases,
    );
  const area =
    analysisArea(analysis) ||
    findExistingName(
      metadata.area,
      vaultContext?.areas,
      `${cleanedTranscript}\n${summaryEn}`,
      vaultContext?.areasAliases,
    );
  const title = `${metadata.date} - ${metadata.type} - ${metadata.topic}`;
  return { attendees, project, area, title };
}

function actionItemLinks(taskLinks) {
  return (taskLinks || [])
    .map((task) => task?.basename && `[[${task.basename}]]`)
    .filter(Boolean);
}

function actionItemBodyLines(actionItems, taskLinks) {
  const links = taskLinks || [];
  if (links.length) {
    return links
      .map((task) => {
        const owner = task.displayOwner ? ` (${task.displayOwner})` : '';
        return task.basename ? `- [ ] [[${task.basename}]]${owner}` : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return actionItems.length
    ? actionItems.join('\n')
    : '- [ ] No explicit action items captured.';
}

/**
 * Normalize action items from the opencode agent contract into a stable shape.
 * Accepts strings or {title, owner, due} objects.
 * @param {Array} items
 * @returns {Array<{title:string, owner:string, due:string|null}>}
 */
export function normalizeContractActionItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (typeof item === 'string') {
        const text = normalizeActionItemText(item);
        return text ? { title: text, owner: '', due: null } : null;
      }
      if (item && typeof item === 'object') {
        const title = normalizeActionItemText(
          item.title || item.task || item.action,
        );
        if (!title) return null;
        const owner = String(item.owner || item.assignee || '').trim();
        const due =
          item.due && /^\d{4}-\d{2}-\d{2}$/.test(String(item.due))
            ? String(item.due)
            : null;
        return { title, owner, due };
      }
      return null;
    })
    .filter(Boolean);
}

const RESERVED_FRONTMATTER_KEYS = new Set([
  'base',
  'Date',
  'Type',
  'Subject',
  'Attendees',
  'Project',
  'Area',
  'Action Items',
  'Decisions',
  'Notes',
  'people',
  'projects',
  'subjects',
  'tags',
]);

/**
 * Convert contract action items into task-creation inputs (resolves owners
 * against existing Person notes so Task People links stay exact).
 * @param {Array<{title:string, owner:string, due:string|null}>} items
 * @param {Object} vaultContext
 * @returns {Array<{title:string, actionItem:string, people:string[], when:string|null, displayOwner:string}>}
 */
export function contractActionItemsToTaskInputs(items, vaultContext) {
  const people = new Map(
    (vaultContext?.people || []).map((name) => [name.toLowerCase(), name]),
  );
  return items.map((item) => {
    const resolved = item.owner
      ? item.owner
          .split(/[,/]&?|\band\b/i)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => people.get(s.toLowerCase()))
          .filter(Boolean)
      : [];
    return {
      title: item.title,
      actionItem: item.title,
      people: resolved,
      when: item.due,
      displayOwner: resolved.length ? resolved.join(', ') : item.owner,
    };
  });
}

/** True if the markdown body already contains a given top-level section. */
function hasTopSection(markdown, heading) {
  const pattern = new RegExp(
    `^##\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`,
    'im',
  );
  return pattern.test(markdown);
}

/**
 * Assemble the final meeting note Markdown.
 *
 * Two input modes:
 *  - code path: pass `summaryZh` + `summaryEn` (markdown). Sections are parsed
 *    from summaryEn to drive frontmatter + the fixed body layout.
 *  - opencode path: pass a `contract` ({summary_en, summary_zh, action_items,
 *    decisions, frontmatter_extra}). The contract's summary_en becomes the
 *    type-specific body; action_items/decisions drive frontmatter + Task notes.
 *
 * In both cases the frontmatter scaffold, Attendees resolution, the 中文总结
 * block, and the verbatim `## Transcript` are produced deterministically here.
 */
/**
 * Course-mode note body. The restructured class note is Chinese-first: the
 * Chinese summary wins when both exist, and the English original is not
 * duplicated into the note (the previous `## Course Summary` block was the
 * single largest source of repeated content in class notes).
 */
function courseBody({ title, summaryZh, summaryEn, cleanedTranscript }) {
  const zh = String(summaryZh || '').trim();
  const en = String(summaryEn || '').trim();
  const summary = zh || en || '_(No summary generated.)_';
  return renderCourseBody({
    title,
    summary,
    language: noteHeadingLanguage(summary),
    transcript: cleanedTranscript,
  });
}

/** 'en' only when the note body is predominantly English. */
function noteHeadingLanguage(text) {
  return detectTextLanguage(text) === 'en' ? 'en' : 'zh';
}

export function runPass4Assemble({
  metadata,
  cleanedTranscript,
  summaryZh,
  summaryEn,
  vaultContext,
  taskLinks,
  contract,
  analysis,
  subject,
  confirmedAttendees,
}) {
  const useContract = contract && typeof contract === 'object';
  const bodySummaryEn = useContract
    ? String(contract.summary_en || '')
    : summaryEn;
  const summaryZhText = useContract
    ? String(contract.summary_zh || '') || String(summaryZh || '')
    : String(summaryZh || '');

  const courseMode = typeof subject === 'string' && subject.trim().length > 0;

  let title;
  if (courseMode) {
    const time = metadata.date ? `${metadata.date} 12:00` : 'Meeting';
    const chineseTopic = String(metadata.topic || summaryZhText || '课程笔记')
      .split('\n')[0]
      .replace(/[#*]/g, '')
      .trim()
      .slice(0, 60);
    title = `${time} - ${chineseTopic || '课程笔记'}`;
  } else {
    const { title: contextTitle } = buildMeetingContext({
      metadata,
      cleanedTranscript,
      summaryEn: bodySummaryEn,
      vaultContext,
      analysis,
    });
    title = contextTitle;
  }

  const attendeesLocked = !courseMode && Array.isArray(confirmedAttendees);
  const lockedAttendees = attendeesLocked
    ? confirmedAttendeeNames(confirmedAttendees, vaultContext)
    : [];
  const attendees = courseMode
    ? []
    : attendeesLocked
      ? lockedAttendees
      : analysisAttendees(analysis).length
        ? analysisAttendees(analysis)
        : inferAttendees(metadata, vaultContext);
  const project =
    analysisProject(analysis) ||
    findExistingName(
      metadata.project,
      vaultContext?.projects,
      `${cleanedTranscript}\n${bodySummaryEn}`,
      vaultContext?.projectsAliases,
    );
  const area =
    analysisArea(analysis) ||
    findExistingName(
      metadata.area,
      vaultContext?.areas,
      `${cleanedTranscript}\n${bodySummaryEn}`,
      vaultContext?.areasAliases,
    );

  let decisions;
  let actionItems;
  let notes;
  if (courseMode) {
    // Homework was removed from class notes on purpose (assignments live in
    // 云谷), so a course note carries no decisions and no action items even if
    // the model or an old contract volunteers a 作业 block.
    decisions = [];
    actionItems = [];
    notes = '';
  } else if (useContract) {
    decisions = (
      Array.isArray(contract.decisions) ? contract.decisions : []
    ).map((item) => normalizeActionItemText(item));
    actionItems = normalizeContractActionItems(contract.action_items).map(
      (item) => item.title,
    );
    notes = '';
  } else {
    decisions = bulletLines(
      sectionBody(bodySummaryEn, MEETING_BODY_SECTIONS, '结论'),
    );
    actionItems = parseActionItems(bodySummaryEn);
    notes = sectionBody(bodySummaryEn, MEETING_BODY_SECTIONS, '分歧与未决');
  }

  const linkedActionItems = actionItemLinks(taskLinks);
  const attendeesBlock = attendees.length
    ? attendees
        .map((name) => {
          const key = String(name).replace(/^people\//, '');
          return `- ${vaultContext?.peopleTitles?.[key] || name}`;
        })
        .join('\n')
    : '';

  // Decide the canonical taxonomy at assembly time, not with a later SQL
  // backfill. Course notes and meetings share `category`; only academic
  // courses receive `subject`, so CCA / tutoring / listening never show up
  // under a subject filter.
  const classification = classifyMeetingNote({
    courseMode,
    course: courseMode ? subject.trim() : '',
    meetingType: metadata.type,
    topic: metadata.topic,
    project,
    actionItems,
    decisions,
  });

  const frontmatter = {
    type: courseMode ? 'lesson' : 'meeting',
    category: classification.category,
    ...(classification.meetingKind
      ? { meeting_kind: classification.meetingKind }
      : {}),
    ...(classification.subject ? { subject: classification.subject } : {}),
    ...(classification.course ? { course: classification.course } : {}),
    ...(classification.courseAliases.length
      ? { course_aliases: classification.courseAliases }
      : {}),
    ...(classification.subjectSlug
      ? { subjects: [classification.subjectSlug] }
      : {}),
    taxonomy_version: classification.taxonomyVersion,
    ...(classification.needsReview ? { needs_review: true } : {}),
    // Provenance for a title that came from a calendar event, so a wrong match
    // can be traced without re-reading DingTalk.
    ...(metadata.calendarEvent?.id
      ? { calendar_event_id: metadata.calendarEvent.id }
      : {}),
    ...(metadata.calendarEvent?.start
      ? { calendar_event_start: metadata.calendarEvent.start }
      : {}),
    Subject: courseMode ? subject.trim() : '',
    ...(courseMode
      ? {}
      : {
          Subtype: metadata.type,
          Date: metadata.date,
          // Lowercase `attendees` is what GBrain's frontmatter link extractor
          // reads (`Attendees` was invisible to it). Keep the legacy capital
          // field for existing readers; new automation only needs this one.
          attendees: toFrontmatterArray(attendees),
          Attendees: toFrontmatterArray(attendees),
          ...(attendeesLocked ? { attendees_confirmed: true } : {}),
          Project: project ? wiki(project) : '',
          Area: area ? wiki(area) : '',
          'Action Items': linkedActionItems.length
            ? linkedActionItems
            : actionItems.map(normalizeActionItemText).filter(Boolean),
          Decisions: decisions
            .map((item) => item.replace(/^-\s+/, ''))
            .join('; '),
          Notes: notes.split('\n').slice(0, 5).join(' ').trim(),
          people: toFrontmatterArray(attendees),
          projects: project ? [wiki(project)] : [],
        }),
    tags: [
      ...new Set([
        courseMode ? 'type/class-summary' : 'type/meeting',
        ...(courseMode ? ['subject/' + subject.trim()] : []),
        ...(metadata.tags || []).filter(
          (tag) =>
            typeof tag === 'string' &&
            tag !== 'type/meeting' &&
            tag !== 'type/class-summary',
        ),
      ]),
    ],
  };

  // Merge type-specific extras from the agent, never overriding the scaffold.
  if (
    useContract &&
    contract.frontmatter_extra &&
    typeof contract.frontmatter_extra === 'object'
  ) {
    for (const [key, value] of Object.entries(contract.frontmatter_extra)) {
      if (
        !RESERVED_FRONTMATTER_KEYS.has(key) &&
        value !== undefined &&
        value !== null
      ) {
        frontmatter[key] = value;
      }
    }
  }

  let body;
  // One renderer for both the code path and the opencode contract: the body is
  // always the model summary re-ordered into the canonical schema, followed by
  // the deterministic attendees block and the transcript anchor.
  const summarySource = bodySummaryEn.trim() || '_(No summary generated.)_';
  if (courseMode) {
    body = courseBody({
      title,
      summaryZh: summaryZhText,
      summaryEn: summarySource,
      cleanedTranscript,
    });
  } else {
    const zhText = summaryZhText.trim();
    const zhSection =
      zhText &&
      detectTextLanguage(summarySource) !== 'zh' &&
      !hasTopSection(summarySource, '中文总结')
        ? zhText
        : '';
    const taskBody = taskLinks?.length
      ? actionItemBodyLines(actionItems, taskLinks)
      : '';
    body = renderMeetingBody({
      title,
      summary: summarySource,
      language: noteHeadingLanguage(summarySource),
      zhSection,
      attendeesBlock,
      transcript: cleanedTranscript,
      sectionOverrides: taskBody ? { 行动项: taskBody } : {},
    });
  }

  return matter.stringify(body, frontmatter);
}
