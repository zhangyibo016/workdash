import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseNote,
  collectCourseHints,
  extractDateHint,
  resolveCourseFromIndex,
  enrichClassSummaryFrontmatter,
  extractActionItems,
  inferDomainTags,
  matchCourseName,
} from './recordingShareMetadata.js';

test('parseNote handles standard, fenced, and missing-closing frontmatter', () => {
  const standard = parseNote(
    '---\nSubject: 设计-I\nDate: 2026-12-08\ntags: [a, b]\n---\n# 设计-I\n正文',
  );
  assert.equal(standard.data.Subject, '设计-I');
  assert.equal(extractDateHint(standard.data, standard.content), '2026-12-08');
  assert.deepEqual(standard.data.tags, ['a', 'b']);
  assert.match(standard.content, /^# 设计-I/);

  const fenced = parseNote(
    '```yaml\n课程: 设计 I\n日期: 2026年12月8日\n```\n## 课程概要\n内容',
  );
  assert.equal(fenced.data['课程'], '设计 I');
  assert.equal(fenced.data['日期'], '2026年12月8日');

  const missingClose = parseNote('---\nSubject: 设计-I\n\n# 标题\n正文');
  assert.equal(missingClose.data.Subject, '设计-I');
  assert.match(missingClose.content, /^# 标题/);

  const plain = parseNote('# 2026-12-08 12:00 - 设计-I\n## 课程概要\n内容');
  assert.deepEqual(plain.data, {});
  assert.match(plain.content, /设计-I/);
});

test('collectCourseHints accepts array, string, nested aliases and H1', () => {
  const hints = collectCourseHints(
    {
      Subject: '设计-I',
      course_aliases: ['设计 I', '设计'],
      nested: { ignored: true },
    },
    '# 2026-12-08 12:00 - 设计-I\n正文',
  );
  assert.ok(hints.includes('设计-I'));
  assert.ok(hints.includes('设计 I'));
  assert.ok(hints.includes('设计'));

  const fromString = collectCourseHints(
    { course_aliases: '设计 I，设计、Design' },
    '',
  );
  assert.deepEqual(fromString, ['设计 I', '设计', 'Design']);

  const fromNested = collectCourseHints(
    { course_aliases: { zh: ['设计 I', '设计'] } },
    '',
  );
  assert.deepEqual(fromNested, ['设计 I', '设计']);
});

test('collectCourseHints ignores taxonomy paths and pure date titles', () => {
  const hints = collectCourseHints(
    { subjects: ['concepts/subject-design'] },
    '# 2026-12-08\n',
  );
  assert.deepEqual(hints, []);
});

test('extractDateHint handles yyyy-mm-dd, slashes, Chinese dates, H1', () => {
  assert.equal(extractDateHint({ Date: '2026-12-08' }, ''), '2026-12-08');
  assert.equal(extractDateHint({ date: '2026/12/8' }, ''), '2026-12-08');
  assert.equal(extractDateHint({ 日期: '2026年12月8日' }, ''), '2026-12-08');
  assert.equal(
    extractDateHint({}, '# 2026-12-08 12:00 - 设计-I'),
    '2026-12-08',
  );
  assert.equal(extractDateHint({}, '没有日期'), null);
});

test('resolveCourseFromIndex prioritizes task id, then transcript, then timetable', () => {
  const tasks = [
    { id: 7, course_name: '设计 I', starts_at: '2026-12-08T04:00:00Z' },
  ];
  const schedule = [
    { name: '设计 I', date: '2026-12-08', start: '12:00', end: '13:00' },
    { name: '物理 I', date: '2026-12-08', start: '14:00', end: '15:00' },
  ];

  assert.deepEqual(
    resolveCourseFromIndex({
      transcript: { task_id: 7, starts_at: '2026-12-08T04:00:00Z' },
      tasks,
      schedule,
      hints: ['设计-I'],
    }),
    { name: '设计 I', source: 'task' },
  );

  assert.deepEqual(
    resolveCourseFromIndex({
      transcript: {
        task_id: 7,
        course_name: '设计-I',
        starts_at: '2026-12-08T04:00:00Z',
      },
      tasks,
      schedule,
      hints: [],
    }),
    { name: '设计 I', source: 'task' },
  );

  assert.deepEqual(
    resolveCourseFromIndex({
      transcript: { course_name: '设计 I', starts_at: '2026-12-08T04:00:00Z' },
      tasks: [],
      schedule: [],
      hints: [],
    }),
    { name: '设计 I', source: 'transcript' },
  );

  assert.deepEqual(
    resolveCourseFromIndex({
      transcript: { starts_at: '2026-12-08T06:10:00Z' },
      tasks: [],
      schedule,
      hints: ['设计-I'],
    }),
    { name: '物理 I', source: 'schedule' },
  );

  assert.deepEqual(
    resolveCourseFromIndex({
      transcript: {},
      tasks: [],
      schedule: [],
      hints: ['设计-I'],
    }),
    { name: '设计-I', source: 'frontmatter' },
  );

  assert.deepEqual(
    resolveCourseFromIndex({ transcript: {}, hints: [] }),
    { name: '', source: 'unknown' },
  );
});

test('matchCourseName returns API spelling for aliases and stays conservative', () => {
  assert.equal(
    matchCourseName(['设计 I', '设计史'], ['设计-I']),
    '设计 I',
  );
  assert.equal(matchCourseName(['设计史'], ['设计']), null);
});

test('enrichClassSummaryFrontmatter fills missing fields without overwriting', () => {
  const enriched = enrichClassSummaryFrontmatter(
    { Subject: '设计 I', Date: '2026-12-08', tags: ['custom'] },
    `# 2026-12-08 12:00 - 设计 I

## 课程概要
内容和设计史有关。

## Homework & Assignments
- [ ] 提交案例作业单
- 完成 PAA 最终成果

## Transcript
- [ ] 这句是课堂原话，不是作业
`,
    { courseName: '设计 I', date: '2026-12-08' },
  );

  assert.equal(enriched.type, 'lesson');
  assert.equal(enriched.Subject, '设计 I');
  assert.equal(enriched.category, '学科课程');
  assert.equal(enriched.subject, '设计');
  assert.equal(enriched.course, '设计-I');
  assert.ok(enriched.course_aliases.includes('设计 I'));
  assert.deepEqual(enriched.subjects, ['concepts/subject-design']);
  assert.equal(enriched.taxonomy_version, 1);
  assert.equal(enriched.needs_review, undefined);
  assert.equal(enriched.meeting_kind, undefined);
  assert.deepEqual(enriched['Action Items'], [
    '提交案例作业单',
    '完成 PAA 最终成果',
  ]);
  assert.ok(enriched.tags.includes('type/class-summary'));
  assert.ok(enriched.tags.includes('subject/设计 I'));
  assert.ok(enriched.tags.includes('custom'));
  assert.ok(enriched.tags.includes('domain/design-history'));
});

test('enrichClassSummaryFrontmatter flags unknown courses and defaults domain', () => {
  const enriched = enrichClassSummaryFrontmatter(
    { Subject: '摄影基础' },
    '# 摄影基础\n## 课程概要\n构图。',
    { courseName: '摄影基础', date: '2026-12-08' },
  );
  assert.equal(enriched.category, '其他');
  assert.equal(enriched.needs_review, true);
  assert.equal(enriched.taxonomy_version, 1);
  assert.ok(enriched.tags.includes('domain/education'));
});

test('extractActionItems ignores transcript and placeholder items', () => {
  assert.deepEqual(
    extractActionItems(`## 作业
- 完成报告
- 无

## Transcript
- 这句话不算`),
    ['完成报告'],
  );
  assert.deepEqual(
    extractActionItems('## 课程概要\n没有作业\n\n## Transcript\n- [ ] 原话'),
    [],
  );
});

test('extractActionItems ignores course bullets when there is no action section', () => {
  assert.deepEqual(
    extractActionItems(`## 考点与老师强调
- 反向传播的链式法则必考
- 记住 sigmoid 的导数形式

## 待深挖
- 为什么用交叉熵而不是 MSE

## Transcript
- 老师说下周有小测`),
    [],
  );
});

test('inferDomainTags keeps existing domains and maps subjects', () => {
  assert.deepEqual(
    inferDomainTags({ existingTags: ['domain/custom'], subject: '设计' }),
    ['domain/custom'],
  );
  assert.deepEqual(inferDomainTags({ subject: '数学' }), [
    'domain/mathematics',
  ]);
  assert.deepEqual(inferDomainTags({ subject: '未知课' }), [
    'domain/education',
  ]);
});
