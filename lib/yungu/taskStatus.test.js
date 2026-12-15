import test from 'node:test';
import assert from 'node:assert/strict';
import taskStatus, { taskExpiry, EXPIRY_WARNING_DAYS } from './taskStatus.js';

const DAY = 86400000;
const NOW = new Date(2026, 9, 1, 12, 0, 0).getTime(); // 2026-10-01 12:00 local
const RETENTION = 40;

/** Builds a settled task submitted `daysAgo` days before NOW. */
function settled(daysAgo) {
  const when = new Date(NOW - daysAgo * DAY);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    doTaskStatus: '已交',
    modifiedTime:
      `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}` +
      ` ${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}`,
    // Deliberately ancient, so a passing test can only come from modifiedTime.
    publishTimeMillis: NOW - 365 * DAY,
    deadlineTimeMillis: NOW - 300 * DAY,
  };
}

test('未交/待修改永远不倒计时，也不会被删', () => {
  for (const status of ['未交', '待修改']) {
    const task = settled(400);
    task.doTaskStatus = status;
    assert.equal(taskExpiry(task, RETENTION, NOW), null);
  }
});

test('窗口外（>10 天）不出提示', () => {
  // 11 天后才到保留期，比窗口还远一天。
  assert.equal(taskExpiry(settled(RETENTION - 11), RETENTION, NOW), null);
});

test('窗口边界正好 10 天就出现', () => {
  const daysAgo = RETENTION - EXPIRY_WARNING_DAYS;
  assert.equal(
    taskExpiry(settled(daysAgo), RETENTION, NOW)?.label,
    '10 天后清除',
  );
});

test('倒计时天数随剩余时间递减', () => {
  assert.equal(taskExpiry(settled(31), RETENTION, NOW)?.label, '9 天后清除');
  assert.equal(taskExpiry(settled(35), RETENTION, NOW)?.label, '5 天后清除');
});

test('今天/明天清除用中文而不是 0 天/1 天', () => {
  assert.equal(
    taskExpiry(settled(RETENTION), RETENTION, NOW)?.label,
    '今天清除',
  );
  assert.equal(
    taskExpiry(settled(RETENTION - 1), RETENTION, NOW)?.label,
    '明天清除',
  );
});

test('已确认（老师批完）同样倒计时', () => {
  const task = settled(35);
  task.doTaskStatus = '已确认';
  assert.equal(taskExpiry(task, RETENTION, NOW)?.label, '5 天后清除');
});

test('倒计时从最后一次提交算，不是从截止时间算', () => {
  // 截止时间在 300 天前（按截止算早该删了），但 5 天前才交：还有 35 天余量，
  // 所以不该出现在窗口里。
  assert.equal(taskExpiry(settled(5), RETENTION, NOW), null);
  // 同一份数据，只把提交时间推到 35 天前，就该剩 5 天——说明读的是 modifiedTime。
  assert.equal(taskExpiry(settled(35), RETENTION, NOW)?.label, '5 天后清除');
});

test('没有 modifiedTime 时退回发布时间', () => {
  const task = settled(35);
  delete task.modifiedTime;
  // 显式给一个 35 天前的 epoch 毫秒：上面 settled() 故意把发布时间设成一年前，
  // 正是为了证明这里用的是我们自己塞进去的值。
  task.publishTimeMillis = NOW - 35 * DAY;
  assert.equal(taskExpiry(task, RETENTION, NOW)?.label, '5 天后清除');
});

test('时间戳全都没有时不倒计时（采集器也不会删它）', () => {
  assert.equal(taskExpiry({ doTaskStatus: '已交' }, RETENTION, NOW), null);
  assert.equal(
    taskExpiry({ doTaskStatus: '已交', modifiedTime: '???' }, RETENTION, NOW),
    null,
  );
});

test('缺少 retentionDays 或 now 时安静返回 null（SSR 首帧不炸）', () => {
  assert.equal(taskExpiry(settled(35), null, NOW), null);
  assert.equal(taskExpiry(settled(35), RETENTION, null), null);
  assert.equal(taskExpiry(null, RETENTION, NOW), null);
});

test('now 传 Date 也认（页面把时钟存成 Date 用的就是这条路径）', () => {
  const asDate = new Date(NOW);
  assert.deepEqual(
    taskExpiry(settled(35), RETENTION, asDate),
    taskExpiry(settled(35), RETENTION, NOW),
  );
});

test('bad_request 守卫：空对象不抛异常', () => {
  assert.equal(taskExpiry({}, RETENTION, NOW), null);
  assert.equal(taskStatus(null, NOW).label, '未知');
});
