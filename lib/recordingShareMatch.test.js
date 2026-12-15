import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beijingDate,
  normalizeCourseName,
  pickMatchingTask,
  pickLatestOpenTask,
  withDateHeader,
} from './recordingShareMatch.js';

test('course names from vault match recording-share names', () => {
  const pairs = [
    ['语文-I', '语文 I'],
    ['S-Academic-English-1-I', 'S Academic English 1'],
    ['大学AI建模与算法-I', '大学AI建模与算法 I'],
    ['大学软件工程-I', '大学软件工程 I'],
    ['荣誉预备微积分-G10-I', '荣誉预备微积分 G10 I'],
    ['荣誉全球理解研究：历史、地理与社会-I', '荣誉全球理解研究：历史、地理与社会 I'],
    ['荣誉物理-I', '荣誉物理 I'],
    ['未来规划-I', '未来规划 I'],
  ];
  for (const [left, right] of pairs) {
    assert.equal(
      normalizeCourseName(left),
      normalizeCourseName(right),
      `${left} should match ${right}`,
    );
  }
  // 以 AI 结尾的课名不能被当成学期后缀 I 去掉。
  assert.notEqual(normalizeCourseName('大学AI'), normalizeCourseName('大学A'));
});

test('beijingDate converts UTC to Asia/Shanghai day', () => {
  assert.equal(beijingDate('2026-12-08T00:00:00Z'), '2026-12-08');
  assert.equal(beijingDate('2026-12-07T16:00:00Z'), '2026-12-08');
  assert.equal(beijingDate('not-a-date'), null);
});

test('pickMatchingTask requires assigned + same course + same day', () => {
  const tasks = [
    {
      id: 1,
      status: 'assigned',
      course_name: '语文 I',
      starts_at: '2026-12-08T04:10:00Z',
    },
    {
      id: 2,
      status: 'submitted',
      course_name: '语文 I',
      starts_at: '2026-12-08T04:10:00Z',
    },
    {
      id: 3,
      status: 'assigned',
      course_name: '大学AI建模与算法 I',
      starts_at: '2026-12-08T01:55:00Z',
    },
    {
      id: 4,
      status: 'assigned',
      course_name: '语文 I',
      starts_at: '2026-12-09T04:10:00Z',
    },
  ];

  assert.equal(
    pickMatchingTask(tasks, {
      subject: '语文-I',
      meetingDate: '2026-12-08',
      createdAt: '2026-12-08T06:00:00Z',
    })?.id,
    1,
  );
  assert.equal(
    pickMatchingTask(tasks, {
      subject: '语文-I',
      meetingDate: '2026-12-10',
      createdAt: '2026-12-10T06:00:00Z',
    }),
    null,
  );
});

test('pickMatchingTask picks the section closest to upload time', () => {
  const tasks = [
    {
      id: 10,
      status: 'assigned',
      course_name: '大学AI建模与算法 I',
      starts_at: '2026-12-08T01:55:00Z',
    },
    {
      id: 11,
      status: 'assigned',
      course_name: '大学AI建模与算法 I',
      starts_at: '2026-12-08T02:45:00Z',
    },
  ];
  assert.equal(
    pickMatchingTask(tasks, {
      subject: '大学AI建模与算法-I',
      meetingDate: '2026-12-08',
      createdAt: '2026-12-08T03:10:00Z',
    })?.id,
    11,
  );
});
test('withDateHeader prepends the Beijing date of the task', () => {
  assert.equal(
    withDateHeader('老师讲了极限。', '2026-12-07T02:00:00Z'),
    '---\nDate: 2026-12-07\n---\n老师讲了极限。',
  );
  // UTC 16:30 已经是上海第二天，日期必须跟着任务走。
  assert.equal(
    withDateHeader('第二节。', '2026-12-07T16:30:00Z'),
    '---\nDate: 2026-12-08\n---\n第二节。',
  );
  // 首尾空白先去掉，避免平台判空或日期头不顶格。
  assert.equal(
    withDateHeader('\n\n  正文  ', '2026-12-07T02:00:00Z'),
    '---\nDate: 2026-12-07\n---\n正文',
  );
});

test('withDateHeader leaves existing date headers untouched', () => {
  const withFm = '---\nDate: 2026-12-07\n---\n老师讲了极限。';
  assert.equal(withDateHeader(withFm, '2026-12-07T02:00:00Z'), withFm);
  const cnHeader = '日期: 2026-12-07\n老师讲了极限。';
  assert.equal(withDateHeader(cnHeader, '2026-12-07T02:00:00Z'), cnHeader);
  // 正文里出现的日期不算日期头，只有开头算。
  const bodyOnly = '老师讲了极限，作业下周一交。';
  assert.ok(withDateHeader(bodyOnly, '2026-12-07T02:00:00Z').startsWith('---\nDate: 2026-12-07'));
});

test('withDateHeader never invents a date', () => {
  assert.equal(withDateHeader('', '2026-12-07T02:00:00Z'), '');
  assert.equal(withDateHeader('正文', null), '正文');
  assert.equal(withDateHeader('正文', 'not-a-date'), '正文');
});

test('withDateHeader ignores date-like lines below the opening lines', () => {
  const text = '课堂记录第一行。\n第二行。\n第三行。\nDate: 2026-01-01';
  assert.ok(
    withDateHeader(text, '2026-12-07T02:00:00Z').startsWith(
      '---\nDate: 2026-12-07\n---\n',
    ),
  );
});

test('withDateHeader strips a UTF-8 BOM before adding the header', () => {
  assert.equal(
    withDateHeader('\uFEFF正文', '2026-12-07T02:00:00Z'),
    '---\nDate: 2026-12-07\n---\n正文',
  );
});

test('withDateHeader injects into existing frontmatter instead of stacking', () => {
  assert.equal(
    withDateHeader(
      '---\ntype: lesson\nSubject: 语文 I\n---\n正文',
      '2026-12-07T02:00:00Z',
    ),
    '---\nDate: 2026-12-07\ntype: lesson\nSubject: 语文 I\n---\n正文',
  );
  const already = '---\nDate: 2026-12-07\n---\n正文';
  assert.equal(withDateHeader(already, '2026-12-07T02:00:00Z'), already);
});

test('pickLatestOpenTask skips submitted tasks and picks the next open one', () => {
  const today = '2026-12-08';
  const now = Date.parse('2026-12-08T05:00:00Z');
  const tasks = [
    {
      id: 1,
      status: 'submitted',
      starts_at: '2026-12-08T04:00:00Z',
      starts_date: today,
    },
    {
      id: 2,
      status: 'assigned',
      starts_at: '2026-12-09T02:00:00Z',
      starts_date: '2026-12-09',
    },
  ];
  assert.equal(pickLatestOpenTask(tasks, { now, todayKey: today })?.id, 2);
});

test('pickLatestOpenTask prefers an open task that already started today', () => {
  const today = '2026-12-08';
  const now = Date.parse('2026-12-08T05:00:00Z');
  const tasks = [
    {
      id: 1,
      status: 'assigned',
      starts_at: '2026-12-08T04:00:00Z',
      starts_date: today,
    },
    {
      id: 2,
      status: 'assigned',
      starts_at: '2026-12-08T06:00:00Z',
      starts_date: today,
    },
    {
      id: 3,
      status: 'assigned',
      starts_at: '2026-12-09T02:00:00Z',
      starts_date: '2026-12-09',
    },
  ];
  assert.equal(pickLatestOpenTask(tasks, { now, todayKey: today })?.id, 1);
});

test('pickLatestOpenTask returns null when everything is submitted', () => {
  const today = '2026-12-08';
  const now = Date.parse('2026-12-08T05:00:00Z');
  const tasks = [
    {
      id: 1,
      status: 'submitted',
      starts_at: '2026-12-08T04:00:00Z',
      starts_date: today,
    },
    {
      id: 2,
      status: 'declined',
      starts_at: '2026-12-08T03:00:00Z',
      starts_date: today,
    },
  ];
  assert.equal(pickLatestOpenTask(tasks, { now, todayKey: today }), null);
});

test('pickLatestOpenTask falls back to the most recent overdue open task', () => {
  const today = '2026-12-08';
  const now = Date.parse('2026-12-08T05:00:00Z');
  const tasks = [
    {
      id: 1,
      status: 'assigned',
      starts_at: '2026-12-06T04:00:00Z',
      starts_date: '2026-12-06',
    },
    {
      id: 2,
      status: 'assigned',
      starts_at: '2026-12-07T04:00:00Z',
      starts_date: '2026-12-07',
    },
  ];
  assert.equal(pickLatestOpenTask(tasks, { now, todayKey: today })?.id, 2);
});
