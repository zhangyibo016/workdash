import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-dingtalk-calendar-test-'));
process.env.YUNGU_PENDING_ACTIONS_DIR = path.join(TMP, 'pending-actions');
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const { prepareAction, readPending } = await import('@/lib/mcp/pendingActions');

const START = '2026-09-30T14:00:00+08:00';
const END = '2026-09-30T15:00:00+08:00';

test('钉钉建日程：缺 title 被拒', async () => {
  await assert.rejects(
    prepareAction({ action: 'calendar.dingtalk_create', args: { start: START } }),
    (e) => e?.reason === 'bad_args' && /title/.test(e.message),
  );
});

test('钉钉建日程：时间必须带时区偏移', async () => {
  await assert.rejects(
    prepareAction({
      action: 'calendar.dingtalk_create',
      args: { title: '周会', start: '2026-09-30T14:00:00' },
    }),
    (e) => e?.reason === 'bad_args' && /时区偏移/.test(e.message),
  );
});

test('钉钉建日程：可直接带会议室入闸', async () => {
  const result = await prepareAction({
    action: 'calendar.dingtalk_create',
    args: { title: '项目评审', start: START, rooms: ['r1', 'r2'] },
  });
  assert.equal(result.pending, true);
  assert.match(result.summary, /2 间会议室/);
});

test('钉钉建循环日程：noEnd 订会议室被拒', async () => {
  await assert.rejects(
    prepareAction({
      action: 'calendar.dingtalk_create',
      args: {
        title: '周会',
        start: START,
        rooms: ['r1'],
        recurrence: { type: 'weekly', interval: 1, daysOfWeek: ['wednesday'], rangeType: 'noEnd' },
      },
    }),
    (e) => e?.reason === 'bad_args' && /rangeType=endDate/.test(e.message),
  );
});

test('钉钉改日程：只给 start 被拒', async () => {
  await assert.rejects(
    prepareAction({
      action: 'calendar.dingtalk_update',
      args: { id: 'e1', start: START },
    }),
    (e) => e?.reason === 'bad_args' && /start 和 end 一起给/.test(e.message),
  );
});

test('钉钉改日程：残缺循环规则被拒', async () => {
  await assert.rejects(
    prepareAction({
      action: 'calendar.dingtalk_update',
      args: {
        id: 'e1',
        recurrence: { type: 'weekly', interval: 1, rangeType: 'noEnd' },
      },
    }),
    (e) => e?.reason === 'bad_args' && /daysOfWeek/.test(e.message),
  );
});

test('钉钉删日程：prepare 落待确认记录，不执行', async () => {
  const result = await prepareAction({
    action: 'calendar.dingtalk_delete',
    args: { id: 'e1' },
  });
  assert.equal(result.pending, true);
  assert.match(result.summary, /软删除/);
  assert.equal(readPending(result.code).state, 'pending');
});

test('钉钉加参会人：正常入闸', async () => {
  const result = await prepareAction({
    action: 'calendar.dingtalk_attendee_add',
    args: { event: 'e1', attendees: ['u1', 'u2'] },
  });
  assert.equal(result.pending, true);
  assert.match(result.summary, /u1, u2/);
});

test('钉钉订会议室：正常入闸，空 rooms 被拒', async () => {
  const result = await prepareAction({
    action: 'calendar.dingtalk_room_add',
    args: { event: 'e1', rooms: ['r1', 'r2'] },
  });
  assert.equal(result.pending, true);
  assert.match(result.summary, /r1, r2/);
  assert.equal(readPending(result.code).state, 'pending');

  await assert.rejects(
    prepareAction({ action: 'calendar.dingtalk_room_add', args: { event: 'e1', rooms: [] } }),
    (e) => e?.reason === 'bad_args' && /roomId/.test(e.message),
  );
});

test('钉钉取消会议室：正常入闸', async () => {
  const result = await prepareAction({
    action: 'calendar.dingtalk_room_delete',
    args: { event: 'e1', rooms: ['r1'] },
  });
  assert.equal(result.pending, true);
  assert.match(result.summary, /取消/);
});
