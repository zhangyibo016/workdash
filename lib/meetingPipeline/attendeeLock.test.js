import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { mergeAttendeesIfUnlocked } from './attendeeLock.js';

describe('mergeAttendeesIfUnlocked', () => {
  it('merges new people into an unlocked list', () => {
    const merged = mergeAttendeesIfUnlocked({
      existingAttendees: ['Alex'],
      newAttendees: ['Bob', 'alex'],
    });
    assert.deepEqual(merged, ['Alex', 'Bob']);
  });

  it('returns null when there is nothing new', () => {
    assert.equal(
      mergeAttendeesIfUnlocked({
        existingAttendees: ['Alex'],
        newAttendees: ['ALEX'],
      }),
      null,
    );
  });

  it('never merges into a confirmed list, even when empty', () => {
    assert.equal(
      mergeAttendeesIfUnlocked({
        existingAttendees: ['Alex'],
        newAttendees: ['Bob'],
        attendeesConfirmed: true,
      }),
      null,
    );
    assert.equal(
      mergeAttendeesIfUnlocked({
        existingAttendees: [],
        newAttendees: ['Bob'],
        attendeesConfirmed: true,
      }),
      null,
    );
  });
});