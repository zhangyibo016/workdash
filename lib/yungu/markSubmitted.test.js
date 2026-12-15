import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMarkSubmittedPayload } from './client.js';

test('personal task puts the user id in userIds and nulls teamIds', () => {
  assert.deepEqual(
    buildMarkSubmittedPayload({
      taskId: 714967,
      userId: 100000000001,
      distributionType: 1,
      teamId: 40530,
    }),
    {
      status: 4,
      taskId: 714967,
      userIds: [100000000001],
      teamIds: null,
    },
  );
});

test('group task moves the id to teamIds and nulls userIds', () => {
  assert.deepEqual(
    buildMarkSubmittedPayload({
      taskId: 714967,
      userId: 100000000001,
      distributionType: 2,
      teamId: 40530,
    }),
    {
      status: 4,
      taskId: 714967,
      userIds: null,
      teamIds: [40530],
    },
  );
});

test('distributionType is compared numerically, so "2" is a group', () => {
  const payload = buildMarkSubmittedPayload({
    taskId: 1,
    userId: 9,
    distributionType: '2',
    teamId: 3,
  });
  assert.equal(payload.userIds, null);
  assert.deepEqual(payload.teamIds, [3]);
});

test('missing userId falls back to an empty personal list, not null', () => {
  const payload = buildMarkSubmittedPayload({ taskId: 5 });
  assert.deepEqual(payload.userIds, []);
  assert.equal(payload.teamIds, null);
});

test('group task without a teamId still nulls userIds and teamIds', () => {
  const payload = buildMarkSubmittedPayload({
    taskId: 5,
    userId: 9,
    distributionType: 2,
  });
  assert.equal(payload.userIds, null);
  assert.equal(payload.teamIds, null);
});
