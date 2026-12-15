import test from 'node:test';
import assert from 'node:assert/strict';

import {
  durationMsFromSegments,
  preferredMeetingTitle,
  resolveJobCalendarEvent,
  storedCalendarEvent,
} from './meetingCalendar.js';

test('durationMsFromSegments uses the last ASR end time', () => {
  assert.equal(
    durationMsFromSegments([
      { start: 0, end: 12.5 },
      { start: 12.5, end: 610 },
    ]),
    610000,
  );
  assert.equal(durationMsFromSegments([]), 60 * 60 * 1000);
  assert.equal(durationMsFromSegments(null), 60 * 60 * 1000);
});

test('preferredMeetingTitle: user hint > event title > nothing', () => {
  const event = { summary: '李四 / 张三 1:1' };
  assert.equal(
    preferredMeetingTitle({ topicHint: '记忆系统同步', calendarEvent: event }),
    '记忆系统同步',
  );
  assert.equal(
    preferredMeetingTitle({ calendarEvent: event }),
    '李四 / 张三 1:1',
  );
  assert.equal(
    preferredMeetingTitle({ topicHint: '新建日程', calendarEvent: event }),
    '李四 / 张三 1:1',
  );
  assert.equal(preferredMeetingTitle({}), '');
});

test('storedCalendarEvent tolerates JSON strings and junk', () => {
  const event = {
    id: 'evt-1',
    summary: 'Weekly sync',
    start: '2026-12-10T06:00:00.000Z',
  };
  assert.equal(
    storedCalendarEvent({ calendarEventJson: JSON.stringify(event) }).summary,
    'Weekly sync',
  );
  assert.equal(storedCalendarEvent({ calendarEventJson: event }).id, 'evt-1');
  assert.equal(storedCalendarEvent({ calendarEventJson: '{oops' }), null);
  assert.equal(storedCalendarEvent({}), null);
});

function eventAt(startIso, summary, extra = {}) {
  return {
    id: `evt-${summary}`,
    summary,
    start: startIso,
    end: new Date(new Date(startIso).getTime() + 60 * 60 * 1000).toISOString(),
    attendees: [{ displayName: 'Alex', responseStatus: 'accepted' }],
    status: 'confirmed',
    ...extra,
  };
}

test('resolveJobCalendarEvent matches an adjacent event and persists it', async () => {
  const saved = [];
  const job = {
    recordedAt: new Date('2026-12-10T06:05:00Z'),
    calendarEventJson: null,
  };
  const event = await resolveJobCalendarEvent({
    job,
    durationMs: 60 * 60 * 1000,
    listEvents: async () => ({
      events: [
        eventAt('2026-12-10T06:00:00Z', 'Weekly sync'),
        eventAt('2026-12-10T09:00:00Z', 'Unrelated later meeting'),
      ],
    }),
    save: async (patch) => saved.push(patch),
  });
  assert.equal(event.summary, 'Weekly sync');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].calendarEventId, 'evt-Weekly sync');
});

test('resolveJobCalendarEvent degrades when matching or the calendar fails', async () => {
  const noEvent = await resolveJobCalendarEvent({
    job: { recordedAt: new Date('2026-12-10T06:05:00Z') },
    listEvents: async () => ({ events: [] }),
  });
  assert.equal(noEvent, null);

  const failed = await resolveJobCalendarEvent({
    job: { recordedAt: new Date('2026-12-10T06:05:00Z') },
    listEvents: async () => {
      throw new Error('dingtalk down');
    },
  });
  assert.equal(failed, null);
});

test('resolveJobCalendarEvent reuses the stored event without a network call', async () => {
  let calls = 0;
  const event = await resolveJobCalendarEvent({
    job: {
      recordedAt: new Date('2026-12-10T06:05:00Z'),
      calendarEventJson: {
        id: 'evt-1',
        summary: 'Stored event',
        start: '2026-12-10T06:00:00.000Z',
      },
    },
    listEvents: async () => {
      calls += 1;
      return { events: [] };
    },
  });
  assert.equal(event.summary, 'Stored event');
  assert.equal(calls, 0);
});

test('resolveJobCalendarEvent respects MEETING_CALENDAR_AUTO_MATCH=0', async () => {
  const prev = process.env.MEETING_CALENDAR_AUTO_MATCH;
  process.env.MEETING_CALENDAR_AUTO_MATCH = '0';
  try {
    let calls = 0;
    const event = await resolveJobCalendarEvent({
      job: { recordedAt: new Date('2026-12-10T06:05:00Z') },
      listEvents: async () => {
        calls += 1;
        return { events: [eventAt('2026-12-10T06:00:00Z', 'Weekly sync')] };
      },
    });
    assert.equal(event, null);
    assert.equal(calls, 0);
  } finally {
    if (prev === undefined) delete process.env.MEETING_CALENDAR_AUTO_MATCH;
    else process.env.MEETING_CALENDAR_AUTO_MATCH = prev;
  }
});
