import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  addOneHour,
  buildAttendeeArgs,
  buildCreateArgs,
  buildDeleteArgs,
  buildRoomArgs,
  buildRoomSearchArgs,
  buildUpdateArgs,
  compactRoom,
  rankSuggestedRooms,
  roomFloor,
} from './calendarCli.js';
import {
  validateIsoInstant,
  validateRecurrence,
} from './calendarRules.js';

test('addOneHour 保留显式时区偏移', () => {
  assert.equal(addOneHour('2026-09-30T14:00:00+08:00'), '2026-09-30T15:00:00+08:00');
  assert.equal(addOneHour('2026-09-30T23:30:00-05:00'), '2026-10-01T00:30:00-05:00');
  assert.equal(addOneHour('2026-09-30T14:00:00Z'), '2026-09-30T15:00:00Z');
});

test('ISO 时间必须带偏移', () => {
  assert.match(validateIsoInstant('2026-09-30', 'start'), /时区偏移/);
  assert.match(validateIsoInstant('2026-09-30T14:00:00', 'start'), /时区偏移/);
  assert.equal(validateIsoInstant('2026-09-30T14:00:00+08:00', 'start'), null);
});

test('循环规则必须 pattern+range 全量', () => {
  assert.deepEqual(validateRecurrence(undefined), []);
  assert.deepEqual(
    validateRecurrence({ type: 'weekly', interval: 1, daysOfWeek: ['monday'], rangeType: 'noEnd' }),
    [],
  );
  assert.match(
    validateRecurrence({ type: 'weekly', interval: 1, rangeType: 'noEnd' }).join('；'),
    /daysOfWeek/,
  );
  assert.match(
    validateRecurrence({ type: 'daily', interval: 1, rangeType: 'numbered' }).join('；'),
    /count/,
  );
  assert.match(
    validateRecurrence({ type: 'absoluteMonthly', interval: 1, dayOfMonth: 32, rangeType: 'noEnd' }).join('；'),
    /dayOfMonth/,
  );
});

test('create 缺省 end 为 start+1h，并带全量循环参数', () => {
  const args = buildCreateArgs({
    title: '周会',
    start: '2026-09-30T14:00:00+08:00',
    attendees: ['u1', 'u2'],
    recurrence: {
      type: 'weekly',
      interval: 1,
      daysOfWeek: ['monday', 'wednesday'],
      rangeType: 'numbered',
      count: 5,
    },
  });
  assert.deepEqual(args.slice(0, 6), [
    'event',
    'create',
    '--title',
    '周会',
    '--start',
    '2026-09-30T14:00:00+08:00',
  ]);
  assert.ok(args.includes('--end'));
  assert.equal(args[args.indexOf('--end') + 1], '2026-09-30T15:00:00+08:00');
  assert.equal(args[args.indexOf('--attendees') + 1], 'u1,u2');
  assert.equal(args[args.indexOf('--recurrence-days-of-week') + 1], 'monday,wednesday');
  assert.equal(args[args.indexOf('--recurrence-range-type') + 1], 'numbered');
  assert.equal(args[args.indexOf('--recurrence-count') + 1], '5');
});

test('create 可直接带会议室；循环订房必须 endDate', () => {
  const args = buildCreateArgs({
    title: '项目评审',
    start: '2026-09-30T14:00:00+08:00',
    rooms: ['r1', 'r2'],
  });
  assert.equal(args[args.indexOf('--rooms') + 1], 'r1,r2');

  const recurring = buildCreateArgs({
    title: '周会',
    start: '2026-09-30T14:00:00+08:00',
    rooms: ['r1'],
    recurrence: {
      type: 'weekly',
      interval: 1,
      daysOfWeek: ['wednesday'],
      rangeType: 'endDate',
      endDate: '2026-12-31T00:00:00+08:00',
    },
  });
  assert.equal(recurring[recurring.indexOf('--rooms') + 1], 'r1');

  assert.throws(
    () =>
      buildCreateArgs({
        title: '周会',
        start: '2026-09-30T14:00:00+08:00',
        rooms: ['r1'],
        recurrence: { type: 'weekly', interval: 1, daysOfWeek: ['wednesday'], rangeType: 'noEnd' },
      }),
    /rangeType=endDate/,
  );
});

test('update 改时间必须 start+end 一起给', () => {
  assert.throws(
    () => buildUpdateArgs({ id: 'e1', start: '2026-09-30T14:00:00+08:00' }),
    /start 和 end 一起给/,
  );
  assert.throws(
    () => buildUpdateArgs({ id: 'e1', end: '2026-09-30T15:00:00+08:00' }),
    /start 和 end 一起给/,
  );

  const args = buildUpdateArgs({
    id: 'e1',
    start: '2026-09-30T14:00:00+08:00',
    end: '2026-09-30T15:00:00+08:00',
  });
  assert.equal(args[args.indexOf('--start') + 1], '2026-09-30T14:00:00+08:00');
  assert.equal(args[args.indexOf('--end') + 1], '2026-09-30T15:00:00+08:00');
});

test('update 不接受空改动或残缺循环规则', () => {
  assert.throws(() => buildUpdateArgs({ id: 'e1' }), /至少要给一个/);
  assert.throws(
    () =>
      buildUpdateArgs({
        id: 'e1',
        recurrence: { type: 'daily', interval: 1 },
      }),
    /rangeType|interval/,
  );
});

test('room search 参数：名称模式与时段模式', () => {
  assert.deepEqual(buildRoomSearchArgs({ roomName: ' 永澄亭 ' }), [
    'room',
    'search',
    '--room-name',
    '永澄亭',
  ]);
  assert.deepEqual(
    buildRoomSearchArgs({
      start: '2026-09-30T14:00:00+08:00',
      end: '2026-09-30T15:00:00+08:00',
      groupId: '25',
      limit: 20,
      page: 0,
    }),
    [
      'room',
      'search',
      '--start',
      '2026-09-30T14:00:00+08:00',
      '--end',
      '2026-09-30T15:00:00+08:00',
      '--group-id',
      '25',
      '--limit',
      '20',
      '--page',
      '0',
    ],
  );
  assert.throws(() => buildRoomSearchArgs({ start: '2026-09-30T14:00:00+08:00' }), /start 和 end/);
});

test('room add/delete 参数与会议室裁剪', () => {
  assert.deepEqual(buildRoomArgs('add', { event: 'e1', rooms: ['r1', 'r2'] }), [
    'room',
    'add',
    '--event',
    'e1',
    '--rooms',
    'r1,r2',
  ]);
  assert.deepEqual(buildRoomArgs('delete', { event: 'e1', rooms: ['r1'] }), [
    'room',
    'delete',
    '--event',
    'e1',
    '--rooms',
    'r1',
  ]);
  assert.throws(() => buildRoomArgs('add', { event: 'e1', rooms: [] }), /rooms/);

  assert.deepEqual(
    compactRoom({
      roomId: 'r1',
      roomName: 'A117-1',
      capacity: 5,
      groupId: '25',
      fullGroupPath: '云谷园区-云谷园区A区',
      labels: [{ labelId: '1', labelName: '电视' }],
      customApprovalProcess: false,
      needApproval: false,
      supportRecurring: true,
      ignored: 'x',
    }),
    {
      roomId: 'r1',
      roomName: 'A117-1',
      capacity: 5,
      groupId: '25',
      fullGroupPath: '云谷园区-云谷园区A区',
      labels: [{ labelId: '1', labelName: '电视' }],
      customApprovalProcess: false,
      needApproval: false,
      supportRecurring: true,
    },
  );
});

test('会议室楼层推断与距 4 楼排序', () => {
  assert.equal(roomFloor('A117-1'), 1);
  assert.equal(roomFloor('B317多功能培训教室'), 3);
  assert.equal(roomFloor('D414-1'), 4);
  assert.equal(roomFloor('4F-01'), 4);
  assert.equal(roomFloor('烘焙区'), null);

  const ranked = rankSuggestedRooms(
    [
      { roomName: 'B317', floor: 3, capacity: 100 },
      { roomName: 'D414-1', floor: 4, capacity: 20 },
      { roomName: 'D325', floor: 3, capacity: 24 },
      { roomName: 'A201-1', floor: 2, capacity: 8 },
      { roomName: '室外篮球场1', floor: null, capacity: 999 },
    ],
    4,
  );
  assert.deepEqual(
    ranked.map((room) => room.roomName),
    ['D414-1', 'D325', 'B317', 'A201-1', '室外篮球场1'],
  );
});

test('delete / attendee 参数构建', () => {
  assert.deepEqual(buildDeleteArgs({ id: 'e1' }), ['event', 'delete', '--id', 'e1']);
  assert.deepEqual(buildAttendeeArgs('add', { event: 'e1', attendees: ['u1'], optional: true }), [
    'attendee',
    'add',
    '--event',
    'e1',
    '--attendees',
    'u1',
    '--optional',
  ]);
  assert.deepEqual(buildAttendeeArgs('delete', { event: 'e1', attendees: ['u1'] }), [
    'attendee',
    'delete',
    '--event',
    'e1',
    '--attendees',
    'u1',
  ]);
});
