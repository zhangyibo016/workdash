import test from 'node:test';
import assert from 'node:assert/strict';
import matter from 'gray-matter';

import {
  sanitizeSubject,
  uniqueMeetingPath,
  outputFilenameFor,
} from './filename.js';
import {
  runPass4Assemble,
  parsePass1Output,
  stripModelNoise,
  detectTextLanguage,
  isMostlyChinese,
  summaryLanguageDirective,
} from './passes.js';

test('sanitizeSubject keeps one safe path segment', () => {
  assert.equal(sanitizeSubject('语文-I'), '语文-I');
  assert.equal(sanitizeSubject('a/b:c*d?e'), 'a b c d e');
  assert.equal(sanitizeSubject('  ..hidden  '), 'hidden');
  assert.equal(sanitizeSubject(''), '');
  assert.equal(sanitizeSubject(null), '');
});

test('uniqueMeetingPath routes notes into the subject folder', async () => {
  const withSubject = await uniqueMeetingPath('2026-10-16 - Class - Topic.md', '语文-I');
  assert.equal(
    withSubject,
    'Class Summary/语文-I/2026-10-16 - Class - Topic.md',
  );

  const withoutSubject = await uniqueMeetingPath('2026-10-16 - Class - Topic.md');
  assert.equal(withoutSubject, 'meetings/2026-10-16 - Class - Topic.md');

  const unsafe = await uniqueMeetingPath('notes.md', 'a/b');
  assert.equal(unsafe, 'Class Summary/a b/notes.md');
});

test('outputFilenameFor returns class path when subject is set', () => {
  assert.equal(
    outputFilenameFor('2026-10-16 - Topic.md', '语文-I'),
    'Class Summary/语文-I/2026-10-16 - Topic.md',
  );
  assert.equal(outputFilenameFor('2026-10-16 - Topic.md', null), 'meetings/2026-10-16 - Topic.md');
  assert.equal(outputFilenameFor('2026-10-16 - Topic.md', '  '), 'meetings/2026-10-16 - Topic.md');
});

test('runPass4Assemble produces course-mode note when subject is set', () => {
  const markdown = runPass4Assemble({
    metadata: {
      date: '2026-10-16',
      type: 'General',
      topic: '文言文实词与句式复习',
      attendees: [],
      tags: [],
    },
    cleanedTranscript: 'speaker: hello',
    summaryZh: '这节课复习了常见文言实词和判断句。',
    summaryEn: 'This lesson reviewed classical Chinese content words and sentence patterns.',
    vaultContext: {},
    taskLinks: null,
    contract: null,
    analysis: null,
    subject: '语文-I',
  });

  const body = markdown.split('---\n').slice(2).join('---\n').trimStart();
  assert.ok(
    body.startsWith('# 2026-10-16 12:00 - 文言文实词与句式复习'),
    body.slice(0, 80),
  );
  assert.match(markdown, /^Subject: 语文-I$/m);
  assert.deepEqual(matter(markdown).data.subjects, [
    'concepts/subject-chinese',
  ]);
  assert.match(markdown, /## 本课定位/);
  assert.match(markdown, /这节课复习了常见文言实词和判断句。/);
  assert.doesNotMatch(markdown, /## Course Summary/);
  assert.doesNotMatch(markdown, /## 结论/);
  assert.doesNotMatch(markdown, /## 行动项/);
  assert.doesNotMatch(markdown, /## 参会人/);
});

test('runPass4Assemble keeps meeting template when no subject', () => {
  const markdown = runPass4Assemble({
    metadata: {
      date: '2026-10-16',
      type: 'General',
      topic: 'Weekly Sync',
      attendees: [],
      tags: [],
    },
    cleanedTranscript: 'speaker: hello',
    summaryZh: '周同步信息。',
    summaryEn: 'Weekly sync.',
    vaultContext: {},
    taskLinks: null,
    contract: null,
    analysis: null,
  });

  // An English summary gets English headings (same structure).
  assert.match(markdown, /## Meeting Goal/);
  assert.match(markdown, /## 中文总结/);
  assert.doesNotMatch(markdown, /## Attendees/);
  assert.equal(matter(markdown).data.subjects, undefined);
});

test('runPass4Assemble renders the canonical meeting structure', () => {
  const markdown = runPass4Assemble({
    metadata: {
      date: '2026-12-10',
      type: '1:1',
      topic: 'Memory sync',
      attendees: [],
      tags: [],
    },
    cleanedTranscript: '张三：开始。\n\n李四：好。',
    summaryEn: `> **一句话结论**：先本地后云端。

## 讨论详情
### 本地数据
- **结论**：先本地缓存（→ C1）。
- **论据**：李四建议共用数据层。
> "先做个本地数据库" — 李四

## 行动项
### @张三
- 安装记忆系统 — 本周 — ← C1 — 需确认 embedding

## 结论
- **C1 先在本机搭记忆系统。**
  依据：李四建议。

## 会议目标
讨论工作台与 Codex 的数据互通。`,
    vaultContext: {
      people: ['李四'],
      peopleTitles: { 李四: '[[li-si]] 李四' },
    },
    taskLinks: null,
    contract: null,
    analysis: null,
    confirmedAttendees: ['李四'],
  });

  const data = matter(markdown).data;
  assert.equal(data.meeting_kind, '任务会议');
  assert.deepEqual(data.attendees, ['[[李四]]']);

  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, [
    '会议目标',
    '结论',
    '行动项',
    '讨论详情',
    '参会人',
    'Transcript',
  ]);
  assert.match(markdown, /> \*\*一句话结论\*\*：先本地后云端。/);
  assert.match(markdown, /- 安装记忆系统 — 本周 — ← C1/);
  assert.doesNotMatch(markdown, /## Agenda|## Notes|## Decisions/);
});

test('runPass4Assemble renders the canonical course structure', () => {
  const markdown = runPass4Assemble({
    metadata: {
      date: '2026-12-14',
      type: 'General',
      topic: '逻辑回归',
      attendees: [],
      tags: [],
    },
    cleanedTranscript: '老师：今天讲分类。',
    summaryEn: `> **本课一句话**：从回归转向二分类。

## 知识地图
| 概念 | 一句话定义 | 类型 | 前置 |
|---|---|---|---|
| sigmoid | 把分数压到 0-1 | 新 | — |

## 逐概念详解
### sigmoid
- **定义**：把任意实数映射到 0 到 1。

## 作业
- **任务**：完成课后练习
- **交付**：纸质
- **截止**：未说明`,
    subject: '大学AI建模与算法-I',
  });

  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, ['知识地图', '逐概念详解', 'Transcript']);
  assert.ok(
    markdown.indexOf('## 知识地图') < markdown.indexOf('## 逐概念详解'),
  );
  // Homework is out of scope for class notes: a model that still emits a 作业
  // block must not leak it into the body or the frontmatter.
  assert.doesNotMatch(markdown, /完成课后练习|## 作业/);
  assert.equal(matter(markdown).data['Action Items'], undefined);
  assert.doesNotMatch(markdown, /## Lecture Overview|## Course Summary/);
});

test('parsePass1Output keeps Chinese topic and sanitizes filename', () => {
  const output = `<!-- meeting-meta
{"type":"Other","topic":"文言文实词与句式复习","attendees":[],"project":"","area":"","tags":["type/meeting"]}
-->

cleaned transcript`;

  const result = parsePass1Output(output, 'class.m4a', new Date(2026, 9, 16));
  assert.equal(result.metadata.topic, '文言文实词与句式复习');
  assert.equal(result.metadata.filename, '2026-10-16 - 文言文实词与句式复习.md');
});

test('stripModelNoise removes leaked self-review and stray metadata', () => {
  const leaked = `[Advisor consultation #1]
[Advisor review]
This is planning text that must not reach the note.
[End of advisor consultation #1]

## Course Overview
Real content.`;
  const cleaned = stripModelNoise(leaked);
  assert.equal(cleaned, '## Course Overview\nReal content.');

  assert.equal(
    stripModelNoise('"tags":["type/meeting","domain/chinese"]\n\n## 课程概要\n正文'),
    '## 课程概要\n正文',
  );
});

test('detectTextLanguage follows the transcript, not the headings', () => {
  assert.equal(detectTextLanguage('我们今天讨论了运营平台的后续安排。'), 'zh');
  assert.equal(
    detectTextLanguage('We reviewed the deployment plan and next steps.'),
    'en',
  );
  // Chinese audio with English technical terms stays Chinese.
  assert.equal(
    detectTextLanguage('这个 MCP server 的 deployment 流程还需要再确认一下。'),
    'zh',
  );
  assert.equal(detectTextLanguage(''), 'und');
  assert.equal(detectTextLanguage('12345 ...'), 'und');
  assert.equal(isMostlyChinese('这个方案可以'), true);
  assert.equal(isMostlyChinese('This plan works'), false);
});

test('summaryLanguageDirective pins Chinese for a Chinese transcript', () => {
  const zh = summaryLanguageDirective('zh');
  assert.match(zh, /Simplified Chinese/);
  assert.match(zh, /write every summary paragraph, bullet, and decision/);
  assert.match(summaryLanguageDirective('en'), /Output language: English/);
});
