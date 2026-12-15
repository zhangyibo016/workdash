import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMarkPayload,
  selectDueTasks,
  toEpochMs,
} from './autoSubmit.mjs';

const MIN = 60_000;
const NOW = 1_800_000_000_000;

function task(patch = {}) {
  return {
    taskPublishId: 1,
    taskId: 2,
    doTaskStatus: '未交',
    deadlineTimeMillis: NOW + MIN,
    distributionType: 1,
    stuId: 100000000001,
    ...patch,
  };
}

test('toEpochMs 同时接受 epoch 数字、数字字符串和本地时间字符串', () => {
  assert.equal(toEpochMs(NOW), NOW);
  assert.equal(toEpochMs(String(NOW)), NOW);
  assert.equal(toEpochMs('2026-12-08 08:00:00'), Date.parse('2026-12-08T08:00:00'));
  assert.equal(toEpochMs(null), 0);
  assert.equal(toEpochMs(''), 0);
  assert.equal(toEpochMs('not-a-date'), 0);
});

test('selectDueTasks 只选截止前 leadMs 内、还没到截止的任务', () => {
  const tasks = [
    task({ taskPublishId: 1, deadlineTimeMillis: NOW + 61_000 }),
    task({ taskPublishId: 2, deadlineTimeMillis: NOW + 30_000 }),
    task({ taskPublishId: 3, deadlineTimeMillis: NOW }),
    task({ taskPublishId: 4, deadlineTimeMillis: NOW - 1 }),
  ];
  assert.deepEqual(
    selectDueTasks(tasks, NOW, { leadMs: MIN }).map((t) => t.taskPublishId),
    [2],
  );
});

test('1 分钟窗口内都会被选中，到截止时刻就停止', () => {
  const tasks = [task({ deadlineTimeMillis: NOW + MIN })];
  assert.equal(selectDueTasks(tasks, NOW, { leadMs: MIN }).length, 1);
  // 窗口内（还剩 59.999s）仍然选
  assert.equal(selectDueTasks(tasks, NOW + 1, { leadMs: MIN }).length, 1);
  // 刚好到截止时刻：remaining === 0，不再选
  assert.equal(selectDueTasks(tasks, NOW + MIN, { leadMs: MIN }).length, 0);
});

test('按截止时间升序返回，已交/已确认不选', () => {
  const tasks = [
    task({ taskPublishId: 2, deadlineTimeMillis: NOW + 50_000 }),
    task({ taskPublishId: 1, deadlineTimeMillis: NOW + 10_000 }),
    task({ taskPublishId: 3, doTaskStatus: '已交' }),
    task({ taskPublishId: 4, doTaskStatus: '已确认' }),
  ];
  assert.deepEqual(
    selectDueTasks(tasks, NOW, { leadMs: MIN }).map((t) => t.taskPublishId),
    [1, 2],
  );
});

test('待修改默认算待交，可关闭', () => {
  const tasks = [task({ doTaskStatus: '待修改' })];
  assert.equal(selectDueTasks(tasks, NOW, { leadMs: MIN }).length, 1);
  assert.equal(
    selectDueTasks(tasks, NOW, { leadMs: MIN, includeRevise: false }).length,
    0,
  );
});

test('可排除小组任务（distributionType=2）', () => {
  const tasks = [task({ doTaskStatus: '未交', distributionType: 2 })];
  assert.equal(selectDueTasks(tasks, NOW, { leadMs: MIN }).length, 1);
  assert.equal(
    selectDueTasks(tasks, NOW, { leadMs: MIN, skipGroup: true }).length,
    0,
  );
});

test('没有截止时间的任务不选', () => {
  const tasks = [task({ deadlineTimeMillis: null })];
  assert.equal(selectDueTasks(tasks, NOW, { leadMs: MIN }).length, 0);
});

test('个人任务把 stuId 放进 userIds', () => {
  assert.deepEqual(buildMarkPayload(task({ taskId: 9 }), { userId: 1 }), {
    status: 4,
    taskId: 9,
    userIds: [100000000001],
    teamIds: null,
  });
});

test('小组任务把 teamId 放进 teamIds、userIds 置 null', () => {
  assert.deepEqual(
    buildMarkPayload(task({ taskId: 9, distributionType: 2, teamId: 77 }), {
      userId: 1,
    }),
    { status: 4, taskId: 9, userIds: null, teamIds: [77] },
  );
});

test('没有 stuId 时退回 session.userId', () => {
  assert.deepEqual(
    buildMarkPayload(task({ taskId: 9, stuId: null }), { userId: 555 }).userIds,
    [555],
  );
});
