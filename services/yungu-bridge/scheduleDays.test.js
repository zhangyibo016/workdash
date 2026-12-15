import test from 'node:test';
import assert from 'node:assert/strict';
import { addDaysKey, localDateKey, normaliseScheduleDays, snapshotCoversDay, toScheduleEntries } from './scheduleDays.mjs';

const MONDAY = new Date(2026, 8, 21).getTime();
const weekStart = MONDAY;

function buckets(spec) {
  return spec.map((n) =>
    Array.from({ length: n }, (_, i) => ({
      name: '课',
      startTime: new Date(2026, 8, 21, 8, i).getTime(),
      endTime: new Date(2026, 8, 21, 9, i).getTime(),
      scheduleType: 2,
    })),
  );
}

const names = (r) => r.days.map((d) => d.dayName);
const dates = (r) => r.days.map((d) => d.date);

test('周一：不丢任何天，今天自然在第一位', () => {
  const r = normaliseScheduleDays(buckets([1, 1, 1, 1, 1, 1, 1]), {
    weekStart,
    today: '2026-09-21',
  });
  assert.equal(r.dropped, 0);
  assert.equal(r.days.length, 7);
  assert.equal(r.days[0].date, '2026-09-21');
  assert.deepEqual(names(r), ['周一', '周二', '周三', '周四', '周五', '周六', '周日']);
});

test('周中：丢掉已过的天，今天在第一位且其后升序', () => {
  const r = normaliseScheduleDays(buckets([1, 1, 1, 1, 1, 1, 1]), {
    weekStart,
    today: '2026-09-23',
  });
  assert.equal(r.dropped, 2);
  assert.equal(r.days[0].date, '2026-09-23', '今天必须在第一位');
  assert.deepEqual(dates(r), ['2026-09-23', '2026-09-24', '2026-09-25', '2026-09-26', '2026-09-27']);
  // 升序：每一项都不早于前一项
  assert.deepEqual(dates(r), [...dates(r)].sort());
});

test('周日：只留今天', () => {
  const r = normaliseScheduleDays(buckets([1, 1, 1, 1, 1, 1, 1]), {
    weekStart,
    today: '2026-09-27',
  });
  assert.equal(r.dropped, 6);
  assert.equal(r.days.length, 1);
  assert.equal(r.days[0].dayName, '周日');
  assert.equal(r.days[0].date, '2026-09-27');
});

test('空日也必须有真实日期 —— 这是「今天没课」和「今天没采到」的唯一区别', () => {
  const r = normaliseScheduleDays(buckets([1, 0, 0, 1, 0, 0, 1]), {
    weekStart,
    today: '2026-09-21',
  });
  assert.equal(r.days.length, 7);
  assert.ok(r.days.every((d) => typeof d.date === 'string' && d.date), '不允许出现 null 日期');
  assert.equal(r.days[2].date, '2026-09-23');
  // 首页 computeNowClass 就是靠 date === today 找到今天这一行
  assert.ok(r.days.some((d) => d.date === '2026-09-23'));
});

test('空日排在中段时也不该把今天挤掉', () => {
  // 周六为空：今天=周六，必须仍然找得到、且在第一位
  const r = normaliseScheduleDays(buckets([1, 1, 1, 1, 1, 0, 1]), {
    weekStart,
    today: '2026-09-26',
  });
  assert.equal(r.days[0].date, '2026-09-26');
  assert.equal(r.days[0].entries.length, 0);
});

test('跨周：整周都过时则全部丢弃', () => {
  const r = normaliseScheduleDays(buckets([1, 1, 1, 1, 1, 1, 1]), {
    weekStart,
    today: '2026-10-05',
  });
  assert.equal(r.days.length, 0);
  assert.equal(r.dropped, 7);
});

test('keepPast 时保留整周，用于排障对照', () => {
  const r = normaliseScheduleDays(buckets([1, 1, 1, 1, 1, 1, 1]), {
    weekStart,
    today: '2026-09-27',
    keepPast: true,
  });
  assert.equal(r.days.length, 7);
  assert.equal(r.dropped, 0);
});

test('周数不足 7 天也不越界（不会凭空造出周一以外的天）', () => {
  const r = normaliseScheduleDays(buckets([1, 1, 1]), { weekStart, today: '2026-09-21' });
  assert.equal(r.days.length, 3);
  assert.deepEqual(dates(r), ['2026-09-21', '2026-09-22', '2026-09-23']);
});

test('空输入安全', () => {
  for (const input of [null, undefined, [], 'x', {}]) {
    const r = normaliseScheduleDays(input, { weekStart, today: '2026-09-21' });
    assert.deepEqual(r.days, []);
    assert.equal(r.dropped, 0);
  }
});

test('addDaysKey 跨月/跨年正确，且不依赖 86400000 毫秒', () => {
  assert.equal(addDaysKey(new Date(2026, 8, 28), 3), '2026-10-01');
  assert.equal(addDaysKey(new Date(2026, 11, 31), 1), '2027-01-01');
  assert.equal(addDaysKey(new Date(2026, 8, 21), 0), '2026-09-21');
  assert.equal(addDaysKey(new Date(2026, 8, 21), -1), '2026-09-20');
  // setDate 走日历语义：3月1日往前一天是 2月28/29，不是「减 86400000 毫秒」
  assert.equal(addDaysKey(new Date(2026, 2, 1), -1), '2026-02-28');
  assert.equal(addDaysKey(new Date(2028, 2, 1), -1), '2028-02-29', '闰年');
});

test('snapshotCoversDay：按日期桶判断今天这份到没到', () => {
  const snapshot = {
    days: [
      { date: '2026-09-21', entries: [] },
      { date: '2026-09-22', entries: [] },
    ],
  };
  assert.equal(snapshotCoversDay(snapshot, '2026-09-21'), true);
  // 空日也算覆盖：桶在就说明采到了这一周，没课和没采到靠它区分
  assert.equal(snapshotCoversDay(snapshot, '2026-09-22'), true);
  // 停在上周的旧快照对不上今天 → 采集器据此重试
  assert.equal(snapshotCoversDay(snapshot, '2026-09-28'), false);
  for (const bad of [null, undefined, {}, { days: null }, { days: [] }]) {
    assert.equal(snapshotCoversDay(bad, '2026-09-21'), false);
  }
  assert.equal(snapshotCoversDay(snapshot, ''), false);
});

test('localDateKey 用本地时区，不用 toISOString', () => {
  const d = new Date(2026, 8, 21, 7, 30);
  assert.equal(localDateKey(d), '2026-09-21');
  // 跨月日界：本地 00:30 不能退回前一天
  assert.equal(localDateKey(new Date(2026, 8, 1, 0, 30)), '2026-09-01');
  assert.equal(localDateKey(new Date(2026, 8, 1, 23, 30)), '2026-09-01');
});

test('toScheduleEntries：零时长的作息项不算课', () => {
  const at = (h, m) => new Date(2026, 8, 21, h, m).getTime();
  const out = toScheduleEntries([
    { name: '起床', startTime: at(7, 0), endTime: at(7, 0), scheduleType: null },
    { name: '大学AI建模', startTime: at(8, 0), endTime: at(8, 40), courseSort: 1, courseColor: '#0054AF', scheduleType: 2, playground: 'D413' },
    { name: '体育活动', startTime: at(10, 0), endTime: at(10, 40), scheduleType: 3, outsidePlaygroundName: '金家渡体育公园' },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].isCourse, false);
  assert.equal(out[0].end, null, 'start===end 应折叠成 null end');
  assert.equal(out[1].isCourse, true);
  assert.equal(out[1].start, '08:00');
  assert.equal(out[1].end, '08:40');
  assert.equal(out[1].period, 1);
  // 教室从平台的 playground 透传；外部场地则用 outsidePlaygroundName
  assert.equal(out[1].location, 'D413');
  assert.equal(out[2].location, '金家渡体育公园');
  assert.equal(out[2].location, out[2].location, 'location 对作息项为 null');
  assert.equal(out[0].location, null);
  // 活动（scheduleType 3）也算课程，且平台没给色时兜固定活动色
  assert.equal(out[2].isCourse, true);
  assert.ok(out[2].color, '活动应有兜底颜色');
});

test('toScheduleEntries 对垃圾输入不抛', () => {
  for (const input of [null, undefined, 'x', {}]) {
    assert.deepEqual(toScheduleEntries(input), []);
  }
  // 单条脏数据不能拖垮整页：丢掉坏项，保留好项
  const at = (h) => new Date(2026, 8, 21, h).getTime();
  assert.equal(toScheduleEntries([null, 3, 'x', { name: '课', startTime: at(8), endTime: at(9), scheduleType: 2 }]).length, 1);
  // startTime 不存在的条目没有展示价值，同样丢掉而不是渲染出 NaN:NaN
  assert.deepEqual(toScheduleEntries([{ name: '无时间' }]), []);
});
