import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MEETING_BODY_SECTIONS,
  COURSE_BODY_SECTIONS,
  splitTopSections,
  normalizeNoteSections,
  renderMeetingBody,
  renderCourseBody,
} from './noteStructure.js';

test('splitTopSections separates the preface and keeps ### inside a section', () => {
  const { preface, sections } = splitTopSections(`# Title

> **一句话结论**：定了。

## 结论
- C1 定了。
### 子标题
细节

## 讨论详情
正文`);
  assert.match(preface, /一句话结论/);
  assert.deepEqual(
    sections.map((section) => section.heading),
    ['结论', '讨论详情'],
  );
  assert.match(sections[0].body, /### 子标题/);
});

test('legacy English meeting headings map onto the canonical Chinese schema', () => {
  const summary = `## Meeting Context & Purpose
为什么开。

## Key Discussion Themes
讨论。

## Decisions
- 定了。

## Action Items
- 做一件事。

## Open Questions & Risks
没定。`;
  const { sections } = normalizeNoteSections(summary, MEETING_BODY_SECTIONS);
  assert.deepEqual(
    sections.map((section) => section.heading),
    ['会议目标', '结论', '行动项', '分歧与未决', '讨论详情'],
  );
});

test('duplicate alias headings collapse and empty duplicates disappear', () => {
  const summary = `## 课程概要
## Lecture Overview
本讲讲梯度下降。

## 知识点
- 定义一。`;
  const { sections } = normalizeNoteSections(summary, COURSE_BODY_SECTIONS);
  const positioning = sections.find(
    (section) => section.heading === '本课定位',
  );
  assert.equal(positioning.body, '本讲讲梯度下降。');
  assert.equal(sections.filter((s) => s.heading === '本课定位').length, 1);
});

test('identical duplicate bodies under different aliases are deduplicated', () => {
  const body = '同一段内容。';
  const summary = `## Course Summary
${body}

## 课程总结
${body}`;
  const { sections } = normalizeNoteSections(summary, COURSE_BODY_SECTIONS);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].body, body);
});

test('empty sections are dropped instead of rendered as placeholders', () => {
  const summary = `## 会议目标
有事。

## 待核实

## 结论
- 定了。`;
  const { sections } = normalizeNoteSections(summary, MEETING_BODY_SECTIONS);
  assert.deepEqual(
    sections.map((section) => section.heading),
    ['会议目标', '结论'],
  );
});

test('extractTldr handles a bare quote and a bold label', () => {
  const bare = normalizeNoteSections(
    '> 今天定了本地缓存方案。\n\n## 结论\n- 定了。',
    MEETING_BODY_SECTIONS,
  );
  assert.equal(bare.tldr, '今天定了本地缓存方案。');

  const labelled = normalizeNoteSections(
    '> **一句话结论**：先本地后云端。\n\n## 结论\n- 定了。',
    MEETING_BODY_SECTIONS,
  );
  assert.equal(labelled.tldr, '先本地后云端。');
});

test('prose-only summaries survive under the first canonical section', () => {
  const meeting = normalizeNoteSections('周同步信息。', MEETING_BODY_SECTIONS);
  assert.deepEqual(meeting.sections, [
    { heading: '会议目标', body: '周同步信息。' },
  ]);

  const course = normalizeNoteSections(
    '这节课复习了实词。',
    COURSE_BODY_SECTIONS,
  );
  assert.deepEqual(course.sections, [
    { heading: '本课定位', body: '这节课复习了实词。' },
  ]);
});

test('renderMeetingBody puts sections in canonical order and keeps the transcript last', () => {
  const body = renderMeetingBody({
    title: '2026-12-10 - 1:1 - Topic',
    summary: `> **一句话结论**：先本地后云端。

## 讨论详情
### 主题
- 论据。

## 行动项
### @张三
- 装记忆系统 — 本周 — ← C1

## 结论
- **C1 先本地。**
  依据：李四建议。

## 会议目标
为什么开。`,
    zhSection: '中文总结正文。',
    attendeesBlock: '- [[li-si]] 李四',
    transcript: '李四：开始吧。',
  });

  const order = [
    '# 2026-12-10 - 1:1 - Topic',
    '> **一句话结论**：先本地后云端。',
    '## 会议目标',
    '## 结论',
    '## 行动项',
    '## 讨论详情',
    '## 中文总结',
    '## 参会人',
    '## Transcript',
  ];
  let cursor = -1;
  for (const marker of order) {
    const index = body.indexOf(marker);
    assert.ok(index > cursor, `${marker} out of order`);
    cursor = index;
  }
  assert.doesNotMatch(body, /## 分歧与未决/);
});

test('renderMeetingBody applies a section override without duplicating it', () => {
  const body = renderMeetingBody({
    title: 'Topic',
    summary: `## 行动项
- 原任务`,
    transcript: 'x',
    sectionOverrides: { 行动项: '- [ ] [[task-note]] (@张三)' },
  });
  assert.match(body, /- \[ \] \[\[task-note\]\] \(@张三\)/);
  assert.doesNotMatch(body, /原任务/);
  assert.equal((body.match(/## 行动项/g) || []).length, 1);
});

test('renderCourseBody orders the knowledge map before concept details', () => {
  const body = renderCourseBody({
    title: '2026-12-10 12:00 - Machine Learning',
    summary: `> **本课一句话**：从方程推到梯度下降。

## 逐概念详解
### 梯度下降（gradient descent）
- **定义**：迭代逼近。

## 知识地图
| 概念 | 一句话定义 | 类型 | 前置 |
|---|---|---|---|
| 梯度下降 | 迭代逼近 | 新 | — |`,
    transcript: '老师：开始。',
  });
  assert.ok(body.indexOf('## 知识地图') < body.indexOf('## 逐概念详解'), body);
  assert.match(body, /^> \*\*本课一句话\*\*：从方程推到梯度下降。/m);
});

test('renderCourseBody drops homework sections instead of leaving them at the tail', () => {
  const body = renderCourseBody({
    title: '2026-12-15 12:00 - 机器学习',
    summary: `> **本课一句话**：讲逻辑回归。

## 知识地图
| 概念 | 一句话定义 | 类型 | 前置 |
|---|---|---|---|
| sigmoid | 压缩到 0-1 | 新 | — |

## 作业
- **任务**：完成课后练习
- **交付**：纸质

## 待深挖
为什么用交叉熵？`,
    transcript: '老师：开始。',
  });
  assert.doesNotMatch(body, /作业|完成课后练习/);
  assert.doesNotMatch(body, /## 作业/);
  assert.ok(body.indexOf('## 知识地图') < body.indexOf('## 待深挖'));
  assert.equal(
    [...body.matchAll(/^## (.+)$/gm)].map((match) => match[1]).join('|'),
    '知识地图|待深挖|Transcript',
  );
});

test('renderCourseBody appends the English original before the transcript', () => {
  const body = renderCourseBody({
    title: 'Topic',
    summary: '## 本课定位\n中文。',
    originalSection: 'English original.',
    transcript: '原始转写。',
  });
  assert.ok(body.indexOf('## 原文摘要 (EN)') < body.indexOf('## Transcript'));
  assert.ok(body.indexOf('## 本课定位') < body.indexOf('## 原文摘要 (EN)'));
});

test('headings follow the note language', () => {
  const englishMeeting = renderMeetingBody({
    title: '2026-12-10 - 1:1 - Sync',
    summary: `> **TL;DR**: ship locally first.

## Meeting Goal
Why.

## Decisions
- **C1 ship locally.**
  Rationale: cheaper.

## Discussion
- Evidence: someone said it.`,
    language: 'en',
    attendeesBlock: '- [[li-si]] Shi Jun',
    transcript: 'A: hi.',
  });
  assert.match(englishMeeting, /> \*\*TL;DR\*\*: ship locally first\./);
  assert.match(englishMeeting, /## Meeting Goal/);
  assert.match(englishMeeting, /## Decisions/);
  assert.match(englishMeeting, /## Attendees/);
  assert.doesNotMatch(englishMeeting, /## 会议目标|## 结论|## 参会人/);

  const chineseMeeting = renderMeetingBody({
    title: '2026-12-10 - 1:1 - 同步',
    summary: `> **一句话结论**：先本地。

## 会议目标
为什么。

## 结论
- **C1 先本地。**
  依据：更省。`,
    language: 'zh',
    attendeesBlock: '- [[li-si]] 李四',
    transcript: 'A: 你好。',
  });
  assert.match(chineseMeeting, /> \*\*一句话结论\*\*：先本地。/);
  assert.match(chineseMeeting, /## 会议目标/);
  assert.match(chineseMeeting, /## 参会人/);
  assert.doesNotMatch(chineseMeeting, /## Meeting Goal|## Attendees/);

  const englishCourse = renderCourseBody({
    title: '2026-12-10 12:00 - ML',
    summary: `> **In one sentence**: regression to classification.

## Lecture Overview
From last week.

## Knowledge Map
| Concept | Definition | Type | Prerequisite |
|---|---|---|---|
| sigmoid | squashes scores | New | — |`,
    language: 'en',
    transcript: 'Teacher: hi.',
  });
  assert.match(englishCourse, /## Lecture Overview/);
  assert.match(englishCourse, /## Knowledge Map/);
  assert.doesNotMatch(englishCourse, /## 本课定位|## 知识地图/);
});
