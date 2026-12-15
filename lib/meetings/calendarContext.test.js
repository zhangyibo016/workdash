import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCalendarCandidates,
  calendarContextBlock,
  cleanEventTitle,
  eventRange,
  isAutoSelectable,
  overlapMinutes,
  pickAutoCalendarEvent,
  sanitizeCalendarEvent,
  shanghaiDayKey,
} from './calendarContext.js';

function event(overrides = {}) {
  return {
    id: 'evt-1',
    summary: 'AI教练时间',
    start: '2026-12-10T10:45:00+08:00',
    end: '2026-12-10T11:25:00+08:00',
    organizer: '李四cicy',
    location: 'D326',
    status: 'confirmed',
    attendees: [
      {
        displayName: '李四cicy',
        optional: false,
        responseStatus: 'accepted',
        self: false,
      },
      {
        displayName: 'Zhang San',
        optional: false,
        responseStatus: 'accepted',
        self: true,
      },
    ],
    ...overrides,
  };
}

describe('calendarContext', () => {
  it('ranks a real 1:1 meeting as high confidence and auto-selectable', () => {
    const [candidate] = buildCalendarCandidates([event()], {
      at: '2026-12-10T10:45:00+08:00',
      durationMs: 40 * 60 * 1000,
    });
    assert.equal(candidate.kind, 'meeting');
    assert.equal(candidate.timing, 'contains');
    assert.equal(candidate.confidence, 'high');
    assert.equal(isAutoSelectable(candidate), true);
    assert.equal(candidate.otherAttendeeCount, 1);
    assert.equal(candidate.selfDisplayName, 'Zhang San');
    const shi = candidate.attendees.find((p) => p.displayName === '李四cicy');
    assert.equal(shi.defaultSelected, true);
    assert.equal(
      candidate.attendees.find((p) => p.self).defaultSelected,
      false,
    );
  });

  it('does not treat a self-only block as a meeting', () => {
    const [candidate] = buildCalendarCandidates(
      [
        event({
          id: 'english',
          summary: '英语督导',
          start: '2026-12-10T19:00:00+08:00',
          end: '2026-12-10T20:00:00+08:00',
          organizer: 'Zhang San',
          attendees: [
            {
              displayName: 'Zhang San',
              optional: false,
              responseStatus: 'accepted',
              self: true,
            },
          ],
        }),
      ],
      { at: '2026-12-10T19:00:00+08:00' },
    );
    assert.equal(candidate.kind, 'personal_block');
    assert.equal(candidate.otherAttendeeCount, 0);
    assert.equal(candidate.confidence, 'low');
    assert.equal(isAutoSelectable(candidate), false);
  });

  it('drops cancelled events', () => {
    const candidates = buildCalendarCandidates(
      [event({ status: 'cancelled' })],
      { at: '2026-12-10T10:45:00+08:00' },
    );
    assert.deepEqual(candidates, []);
  });

  it('treats a recording made shortly after a meeting as a near match', () => {
    const [candidate] = buildCalendarCandidates([event()], {
      at: '2026-12-10T11:45:00+08:00',
    });
    assert.equal(candidate.timing, 'near');
    assert.equal(candidate.gapMinutes, 20);
    assert.equal(candidate.confidence, 'medium');
    assert.equal(isAutoSelectable(candidate), true);
  });

  it('does not auto-match a recording 36 minutes away by default', () => {
    const [candidate] = buildCalendarCandidates([event()], {
      at: '2026-12-10T12:01:00+08:00',
    });
    assert.equal(candidate.timing, 'same_day');
    assert.equal(candidate.gapMinutes, 36);
    assert.equal(isAutoSelectable(candidate), false);
  });

  it('keeps a same-day event far from the recording as low confidence', () => {
    const [candidate] = buildCalendarCandidates(
      [
        event({
          start: '2026-12-10T19:00:00+08:00',
          end: '2026-12-10T20:00:00+08:00',
        }),
      ],
      { at: '2026-12-10T10:45:00+08:00' },
    );
    assert.equal(candidate.timing, 'same_day');
    assert.equal(candidate.confidence, 'low');
    assert.equal(isAutoSelectable(candidate), false);
  });

  it('excludes declined attendees and does not default-check tentative ones', () => {
    const [candidate] = buildCalendarCandidates(
      [
        event({
          attendees: [
            {
              displayName: '李四cicy',
              optional: false,
              responseStatus: 'accepted',
              self: false,
            },
            {
              displayName: 'Bob 陈六',
              optional: false,
              responseStatus: 'tentative',
              self: false,
            },
            {
              displayName: '已拒绝的人',
              optional: false,
              responseStatus: 'declined',
              self: false,
            },
            {
              displayName: 'Zhang San',
              optional: false,
              responseStatus: 'accepted',
              self: true,
            },
          ],
        }),
      ],
      { at: '2026-12-10T10:45:00+08:00' },
    );
    const names = candidate.attendees.map((p) => p.displayName);
    assert.ok(names.includes('李四cicy'));
    assert.ok(names.includes('Bob 陈六'));
    assert.ok(!names.includes('已拒绝的人'));
    assert.equal(
      candidate.attendees.find((p) => p.displayName === '李四cicy')
        .defaultSelected,
      true,
    );
    assert.equal(
      candidate.attendees.find((p) => p.displayName === 'Bob 陈六')
        .defaultSelected,
      false,
    );
  });

  it('parses date-only events as Shanghai days', () => {
    const range = eventRange({
      start: '2026-12-10',
      end: '2026-12-10',
      allDay: true,
    });
    assert.equal(range.allDay, true);
    assert.equal(shanghaiDayKey(range.start), '2026-12-10');
    assert.equal(range.end.getTime() > range.start.getTime(), true);
  });

  it('computes overlap in minutes', () => {
    assert.equal(
      overlapMinutes(
        new Date('2026-12-10T10:45:00+08:00'),
        new Date('2026-12-10T11:25:00+08:00'),
        new Date('2026-12-10T11:00:00+08:00'),
        new Date('2026-12-10T12:00:00+08:00'),
      ),
      25,
    );
    assert.equal(
      overlapMinutes(
        new Date('2026-12-10T10:00:00+08:00'),
        new Date('2026-12-10T11:00:00+08:00'),
        new Date('2026-12-10T12:00:00+08:00'),
        new Date('2026-12-10T13:00:00+08:00'),
      ),
      0,
    );
  });

  it('sorts the overlapping meeting ahead of a personal block', () => {
    const candidates = buildCalendarCandidates(
      [
        event({
          id: 'english',
          summary: '英语督导',
          start: '2026-12-10T19:00:00+08:00',
          end: '2026-12-10T20:00:00+08:00',
          organizer: 'Zhang San',
          attendees: [
            {
              displayName: 'Zhang San',
              optional: false,
              responseStatus: 'accepted',
              self: true,
            },
          ],
        }),
        event(),
      ],
      { at: '2026-12-10T10:45:00+08:00' },
    );
    assert.equal(candidates[0].id, 'evt-1');
    assert.equal(candidates[1].id, 'english');
  });
});
describe('cleanEventTitle', () => {
  it('strips labels, dates, times, and decorations', () => {
    assert.equal(
      cleanEventTitle('会议：2026-12-10 14:00 李四 / 张三 1:1 (14:00-14:45)'),
      '李四 / 张三 1:1',
    );
    assert.equal(
      cleanEventTitle('【讲座】Human Connection and AI'),
      '讲座 Human Connection and AI',
    );
    assert.equal(cleanEventTitle('  周会  '), '周会');
  });

  it('rejects placeholder and dateless junk', () => {
    for (const raw of [
      '',
      '新建日程',
      'new event',
      'Untitled',
      '2026-12-10',
      '14:00',
      '会议',
    ]) {
      assert.equal(
        cleanEventTitle(raw),
        '',
        `expected "${raw}" to be unusable`,
      );
    }
  });

  it('truncates without breaking the filename', () => {
    const title = cleanEventTitle('A'.repeat(120));
    assert.equal(title.length, 61);
    assert.ok(title.endsWith('…'));
  });
});

describe('calendarContextBlock', () => {
  it('labels participants as unconfirmed hints', () => {
    const block = calendarContextBlock({
      summary: 'Human Connection and AI in Education',
      start: '2026-12-10T06:00:00Z',
      end: '2026-12-10T07:00:00Z',
      location: '礼堂',
      source: 'dingtalk_calendar',
      attendees: [{ displayName: 'Guest Speaker' }, { displayName: '李四' }],
    });
    assert.match(block, /会议日程：Human Connection and AI in Education/);
    assert.match(block, /来源：钉钉日程/);
    assert.match(block, /时间：12\/10 14:00–15:00（上海）/);
    assert.match(block, /地点：礼堂/);
    assert.match(block, /日程参与者：Guest Speaker、李四（仅提示，未确认）/);
  });

  it('renders English for English notes', () => {
    const block = calendarContextBlock(
      {
        summary: 'Weekly sync',
        start: '2026-12-10T06:00:00Z',
        attendees: [{ displayName: 'Alex' }],
      },
      'en',
    );
    assert.match(block, /Calendar: Weekly sync/);
    assert.match(
      block,
      /Calendar participants: Alex \(hint only — unconfirmed\)/,
    );
    assert.doesNotMatch(block, /会议日程/);
  });
});

describe('sanitizeCalendarEvent', () => {
  it('keeps only the fields the pipeline needs', () => {
    const event = sanitizeCalendarEvent({
      id: 'evt-1',
      summary: 'Weekly sync',
      start: '2026-12-10T06:00:00Z',
      end: '2026-12-10T07:00:00Z',
      location: 'Room 1',
      organizer: 'secret@example.com',
      attendees: [
        { displayName: 'Alex', email: 'alex@example.com' },
        { displayName: '' },
      ],
      status: 'confirmed',
    });
    assert.deepEqual(event, {
      id: 'evt-1',
      summary: 'Weekly sync',
      start: '2026-12-10T06:00:00.000Z',
      end: '2026-12-10T07:00:00Z',
      location: 'Room 1',
      source: 'dingtalk_calendar',
      kind: null,
      confidence: null,
      timing: null,
      attendees: [{ displayName: 'Alex', canonicalName: null }],
    });
    assert.equal(sanitizeCalendarEvent({ summary: 'no start' }), null);
    assert.equal(sanitizeCalendarEvent(null), null);
  });
});

describe('pickAutoCalendarEvent', () => {
  it('only takes auto-selectable candidates', () => {
    const low = { confidence: 'low', kind: 'meeting', timing: 'near' };
    const personal = {
      confidence: 'high',
      kind: 'personal_block',
      timing: 'contains',
    };
    const good = { confidence: 'high', kind: 'meeting', timing: 'overlap' };
    assert.equal(pickAutoCalendarEvent([low, personal, good]), good);
    assert.equal(pickAutoCalendarEvent([low, personal]), null);
  });
});
