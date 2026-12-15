import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAttendeeDetection } from './attendeeDetection.js';

const people = [
  { name: 'alice-li', displayName: 'Alice Li' },
  { name: 'bob-chen', displayName: 'Bob Chen' },
  { name: 'carol-wang', displayName: 'Carol Wang' },
  { name: 'zhang-san', displayName: 'Zhang San' },
];

test('separates confirmed, missing, extra and self matches', () => {
  const detection = buildAttendeeDetection({
    attendeeIds: ['alice-li', 'carol-wang'],
    selfIds: ['zhang-san'],
    people,
    results: [
      {
        file: 'part-1.mp3',
        clusters: [
          {
            cluster: 0,
            duration: 30,
            score: 0.91,
            matched: true,
            person_id: 'alice-li',
            display_name: 'Alice Li',
          },
          {
            cluster: 1,
            duration: 9,
            score: 0.8,
            matched: true,
            person_id: 'bob-chen',
            display_name: 'Bob Chen',
          },
          {
            cluster: 2,
            duration: 12,
            score: 0.88,
            matched: true,
            person_id: 'zhang-san',
            display_name: 'Zhang San',
          },
          {
            cluster: 3,
            duration: 7,
            score: 0.3,
            matched: false,
            person_id: null,
            candidates: [{ person_id: 'bob-chen', score: 0.3 }],
          },
        ],
      },
      {
        file: 'part-2.mp3',
        clusters: [
          {
            cluster: 0,
            duration: 5,
            score: 0.93,
            matched: true,
            person_id: 'alice-li',
            display_name: 'Alice Li',
          },
        ],
      },
    ],
  });

  assert.equal(detection.confirmed.length, 2);
  assert.deepEqual(
    detection.confirmed.map((row) => [row.person_id, row.detected]),
    [
      ['alice-li', true],
      ['carol-wang', false],
    ],
  );
  const alice = detection.confirmed.find((row) => row.person_id === 'alice-li');
  assert.equal(alice.score, 0.93);
  assert.equal(alice.duration_seconds, 35);
  assert.equal(alice.clusters, 2);
  assert.deepEqual(alice.files, ['part-1.mp3', 'part-2.mp3']);

  assert.deepEqual(
    detection.missing.map((row) => row.person_id),
    ['carol-wang'],
  );
  assert.deepEqual(
    detection.detected.map((row) => row.person_id),
    ['alice-li', 'bob-chen'],
  );
  assert.deepEqual(
    detection.extra.map((row) => row.person_id),
    ['bob-chen'],
  );
  assert.equal(
    detection.detected.some((row) => row.person_id === 'zhang-san'),
    false,
    'the user must never appear as an attendee',
  );
  assert.equal(
    'unknown_clusters' in detection,
    false,
    'unmatched voices are ignored, not surfaced as attendees',
  );
});

test('dedupes ids and never treats the user as a confirmed attendee', () => {
  const detection = buildAttendeeDetection({
    attendeeIds: ['alice-li', 'alice-li', 'zhang-san'],
    selfIds: ['zhang-san'],
    people,
    results: [],
  });

  assert.deepEqual(
    detection.confirmed.map((row) => row.person_id),
    ['alice-li'],
  );
  assert.deepEqual(detection.detected, []);
  assert.deepEqual(detection.extra, []);
});

test('ignores unmatched voices and keeps only attendee evidence', () => {
  const detection = buildAttendeeDetection({
    attendeeIds: ['alice-li'],
    people: [],
    results: [
      {
        file: 'meeting.mp3',
        clusters: [
          {
            cluster: 0,
            duration: 4,
            score: 0.7,
            matched: true,
            person_id: 'alice-li',
            display_name: '',
          },
          { cluster: 1, duration: 2, matched: false },
        ],
      },
    ],
  });

  assert.equal(detection.detected[0].display_name, 'alice-li');
  assert.equal(detection.detected[0].score, 0.7);
  assert.deepEqual(
    detection.detected.map((row) => row.person_id),
    ['alice-li'],
  );
  assert.deepEqual(detection.missing, []);
});
