import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveAllowedPersonIds,
  voiceprintNumSpeakers,
} from './voiceprintParams.js';

test('voiceprintNumSpeakers always lets the sidecar cluster by threshold', () => {
  // Forcing attendeeCount + 1 can merge two real speakers into one cluster;
  // that cluster then contaminates auto-enrollment. Auto clustering is safer.
  assert.equal(voiceprintNumSpeakers([]), -1);
  assert.equal(voiceprintNumSpeakers(null), -1);
  assert.equal(voiceprintNumSpeakers(['A']), -1);
  assert.equal(voiceprintNumSpeakers(['A', 'B']), -1);
  assert.equal(
    voiceprintNumSpeakers(Array.from({ length: 20 }, (_, i) => `P${i}`)),
    -1,
  );
});

test('resolveAllowedPersonIds resolves aliases and drops unknown names', () => {
  const directory = { lookup: new Map() };
  const resolve = (name, dir) =>
    ({
      '张三（Zhang San）': 'zhang-san',
      'Zhang San': 'zhang-san',
      王五: 'wang-wu',
    })[name] || null;
  assert.deepEqual(
    resolveAllowedPersonIds(
      ['张三（Zhang San）', 'Zhang San', '王五', '未录入的人'],
      directory,
      resolve,
    ),
    ['zhang-san', 'wang-wu'],
  );
});
