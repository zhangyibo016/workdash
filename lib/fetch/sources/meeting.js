/**
 * lib/fetch/sources/meeting.js — capture a DingTalk AI 听记 (minutes) as a note.
 *
 * `+latest` resolves "my most recent 听记" (optionally narrowed by --keyword)
 * and `+detail` returns one bundle per artifact:
 *   basic.result{title,url,startTime,endTime,duration} / summary.result.fullSummary
 *   (already Markdown) / keywords.result.keywords[] / todos.result.dingtalkTodoList[]
 *   / transcript.paragraphList[].
 * Each artifact carries its own `success`, and a partial bundle exits non-zero,
 * so lib/fetch/sources/dws.js keeps the first document instead of failing it.
 *
 * The transcript is paged server-side and can run to thousands of paragraphs, so
 * it is opt-in and hard-capped here: the note is meant to be readable.
 */

import { CaptureError } from '../errors.js';
import { clip, durationLabel, joinParts, shanghaiLabel } from '../render.js';
import { firstValue, runDws } from './dws.js';

export const meta = {
  id: 'meeting',
  label: '会议听记',
  hint: '抓一条钉钉 AI 听记（默认取我最新的一条），摘要/关键词/待办存进 inbox/meeting/',
  dir: 'inbox/meeting',
  slow: true,
  auto: true,
  fields: [
    {
      name: 'id',
      label: '听记 taskUuid',
      type: 'text',
      placeholder: '选填，留空则取我最新的一条',
    },
    {
      name: 'keyword',
      label: '标题关键词',
      type: 'text',
      placeholder: '选填，配合"取最新一条"缩小范围，例如 周会',
    },
    {
      name: 'transcript',
      label: '是否带逐字稿',
      type: 'select',
      options: [
        { value: 'no', label: '不带（默认，只存摘要）' },
        { value: 'yes', label: '带上（最多 300 段）' },
      ],
    },
  ],
};

const TRANSCRIPT_PAGE_LIMIT = 5;
const MAX_TRANSCRIPT_PARAGRAPHS = 300;
const MAX_PARAGRAPH_CHARS = 500;

/** Offset milliseconds → `mm:ss` (transcript paragraphs are relative to t0). */
function clockLabel(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function unwrap(section) {
  return section && typeof section === 'object'
    ? (section.result ?? null)
    : null;
}

function pickId({ id, keyword }) {
  const wanted = String(id || '').trim();
  if (wanted) return Promise.resolve(wanted);

  const args = ['minutes', '+latest'];
  const filter = String(keyword || '').trim();
  if (filter) args.push('--keyword', filter);

  return runDws(args).then((result) => {
    const resolved = firstValue(result, ['taskUuid', 'id']);
    if (!resolved) {
      throw new CaptureError(
        filter ? `没有匹配「${filter}」的听记` : '你名下还没有任何听记',
        { status: 404 },
      );
    }
    return String(resolved);
  });
}

export async function capture({ id, keyword, transcript } = {}) {
  const taskUuid = await pickId({ id, keyword });
  const wantTranscript = String(transcript || 'no') === 'yes';

  const artifacts = ['basic', 'summary', 'keywords', 'todos'];
  if (wantTranscript) artifacts.push('transcript');

  const args = [
    'minutes',
    '+detail',
    '--id',
    taskUuid,
    '--artifacts',
    artifacts.join(','),
  ];
  if (wantTranscript) args.push('--page-limit', String(TRANSCRIPT_PAGE_LIMIT));

  const detail = await runDws(args);

  const basic = unwrap(detail.basic) || {};
  const summary = unwrap(detail.summary) || {};
  const keywords = unwrap(detail.keywords) || {};
  const todos = unwrap(detail.todos) || {};

  const title =
    firstValue(basic, ['title', 'name']) || `听记 ${taskUuid.slice(0, 12)}`;
  const fullSummary = String(
    firstValue(summary, ['fullSummary', 'summary']) || '',
  ).trim();
  const keywordList = Array.isArray(keywords.keywords)
    ? keywords.keywords.filter(Boolean)
    : [];
  const todoList = Array.isArray(todos.dingtalkTodoList)
    ? todos.dingtalkTodoList
    : [];
  const paragraphs = Array.isArray(detail.transcript?.paragraphList)
    ? detail.transcript.paragraphList
    : [];

  const hasContent =
    fullSummary || keywordList.length || todoList.length || paragraphs.length;
  if (!hasContent) {
    throw new CaptureError(`这条听记还没有可用的摘要/逐字稿：${title}`, {
      status: 404,
    });
  }

  const sections = [];
  if (fullSummary) {
    // dws' fullSummary already opens with its own `## 核心摘要`, so wrapping it
    // again renders the same heading twice.
    sections.push(
      /^#{1,6}\s/.test(fullSummary)
        ? fullSummary
        : `## 核心摘要\n\n${fullSummary}`,
    );
  }
  if (keywordList.length) {
    sections.push(
      `## 关键词\n\n${keywordList.map((word) => `- ${word}`).join('\n')}`,
    );
  }
  if (todoList.length) {
    const lines = todoList.map(
      (todo) => `- [ ] ${todo.title || todo.content || '(无内容)'}`,
    );
    sections.push(`## 行动项\n\n${lines.join('\n')}`);
  }
  if (paragraphs.length) {
    const kept = paragraphs.slice(0, MAX_TRANSCRIPT_PARAGRAPHS);
    const lines = kept.map((paragraph) => {
      const speaker =
        paragraph.nickName || paragraph.speakerDisplay?.nickName || '发言人';
      return `**${speaker}** (\`${clockLabel(paragraph.startTime)}\`)：${clip(
        paragraph.paragraph,
        MAX_PARAGRAPH_CHARS,
      )}`;
    });
    const more =
      paragraphs.length > kept.length
        ? `\n\n> 逐字稿共 ${paragraphs.length} 段，此处保留前 ${kept.length} 段。`
        : '';
    sections.push(`## 逐字稿\n\n${lines.join('\n\n')}${more}`);
  }

  const startedAt = basic.startTime ? new Date(Number(basic.startTime)) : null;
  const url = firstValue(basic, ['url']);
  const header = joinParts([
    startedAt ? shanghaiLabel(startedAt) : '',
    basic.duration ? durationLabel(basic.duration) : '',
    url ? `[在钉钉中打开](${url})` : '',
  ]);

  const failures =
    detail.complete === false && Array.isArray(detail.failures)
      ? detail.failures
          .map(
            (failure) =>
              `- \`${failure.artifact}\`：${failure.error || '未知原因'}`,
          )
          .join('\n')
      : '';

  // No blank-string separators here: filter(Boolean) would delete them, leaving
  // every block joined by a single newline instead of a Markdown paragraph break.
  const body = [
    `# ${title}`,
    header ? `> ${header}` : '',
    failures ? `> 部分产物抓取失败：\n${failures}` : '',
    sections.join('\n\n'),
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    title,
    dir: meta.dir,
    source: meta.id,
    frontmatter: {
      // `source` (→ knowledge) rather than `meeting`: this is an imported copy,
      // not the canonical note the meeting pipeline owns under meetings/.
      type: 'source',
      title,
      Source: 'meeting',
      Minutes: taskUuid,
      Url: url || null,
      StartedAt: startedAt ? startedAt.toISOString() : null,
      DurationMs: basic.duration ?? null,
      Captured: new Date().toISOString(),
      tags: ['inbox', 'meeting'],
    },
    body,
  };
}
