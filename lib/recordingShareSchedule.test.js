import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSchedulePayload,
  isSundayAfterSyncHour,
  nextMondayKey,
  termForWeek,
} from './recordingShareSchedule.js';

test('nextMondayKey returns the upcoming Monday', () => {
  assert.equal(nextMondayKey(new Date(2026, 11, 2)), '2026-12-07'); // Wed
  assert.equal(nextMondayKey(new Date(2026, 11, 6)), '2026-12-07'); // Sun
  assert.equal(nextMondayKey(new Date(2026, 11, 7)), '2026-12-14'); // Mon
});

test('termForWeek follows the school fall/spring naming', () => {
  assert.equal(termForWeek('2026-12-07'), '2026-fall');
  assert.equal(termForWeek('2027-01-04'), '2026-fall');
  assert.equal(termForWeek('2027-03-01'), '2027-spring');
});

test('buildSchedulePayload merges courses, dedupes slots and skips empty ones', () => {
  const snapshot = {
    weekStart: '2026-12-07',
    days: [
      {
        date: '2026-12-07',
        entries: [
          { name: '语文 I', isCourse: true, start: '08:45', end: '09:25', location: 'A1' },
          { name: '语文 I', isCourse: true, start: '08:45', end: '09:25', location: 'A1' },
          { name: '起床', isCourse: false, start: '07:00', end: null },
        ],
      },
      {
        date: '2026-12-08',
        entries: [
          { name: '语文 I', isCourse: true, start: '12:10', end: '12:50', location: 'A2' },
          { name: '体育 I', isCourse: true, start: '10:00', end: '10:40', location: '操场' },
          { name: '零时长', isCourse: true, start: '10:00', end: '10:00' },
        ],
      },
    ],
  };

  const payload = buildSchedulePayload(snapshot);
  assert.equal(payload.week, '2026-12-07');
  assert.equal(payload.term, '2026-fall');

  const chinese = payload.courses.find((c) => c.name === '语文 I');
  assert.equal(chinese.slots.length, 2);
  assert.deepEqual(chinese.slots[0], {
    weekday: 0,
    start: '08:45',
    end: '09:25',
    location: 'A1',
  });
  assert.deepEqual(chinese.slots[1], {
    weekday: 1,
    start: '12:10',
    end: '12:50',
    location: 'A2',
  });

  // 「原始课表」：体育等由平台自己过滤，这里不提前删。
  assert.ok(payload.courses.some((c) => c.name === '体育 I'));
  assert.ok(!payload.courses.some((c) => c.name === '零时长'));
  assert.ok(!payload.courses.some((c) => c.name === '起床'));
});

test('only runs on Sunday after 10:00 local time', () => {
  assert.equal(isSundayAfterSyncHour(new Date(2026, 11, 6, 9, 59)), false);
  assert.equal(isSundayAfterSyncHour(new Date(2026, 11, 6, 10, 0)), true);
  assert.equal(isSundayAfterSyncHour(new Date(2026, 11, 7, 10, 0)), false);
});
