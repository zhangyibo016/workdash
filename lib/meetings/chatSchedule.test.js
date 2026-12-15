import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isAutoSelectable } from './calendarContext';
import {
  chatCandidatesFromResults,
  parseAnnouncementText,
} from './chatSchedule';

const LECTURE_SNIPPET = `李四cicy:大家早上好！[送花花]

今天中午，来自斯坦福的Guest Speaker老师将带来讲座《从“我”到“我们”：在 AI 时代，用关系重塑学习》，欢迎大家前去参加并提问交流！

时间：12月10日（今天）12:00-12:50 
地点：D410教室

主题：本次分享将围绕“关系性智能与关系性未来”展开，结合她在人工智能与教育领域的研究。`;

describe('chatSchedule', () => {
  it('parses the lecture announcement into a dated event', () => {
    const [event] = parseAnnouncementText(LECTURE_SNIPPET, {
      messageDate: '2026-12-10T08:46:51+08:00',
    });
    assert.equal(
      event.title,
      '从“我”到“我们”：在 AI 时代，用关系重塑学习',
    );
    assert.equal(event.start.toISOString(), '2026-12-10T04:00:00.000Z');
    assert.equal(event.end.toISOString(), '2026-12-10T04:50:00.000Z');
    assert.equal(event.location, 'D410教室');
  });

  it('resolves relative day words against the message date', () => {
    const [event] = parseAnnouncementText(
      '明天下午2:00-3:30 在D410有分享会',
      { messageDate: '2026-12-10T08:00:00+08:00' },
    );
    assert.equal(event.start.toISOString(), '2026-12-11T06:00:00.000Z');
    assert.equal(event.end.toISOString(), '2026-12-11T07:30:00.000Z');
    assert.equal(event.location, 'D410');
  });

  it('drops messages without a concrete time range', () => {
    assert.deepEqual(
      parseAnnouncementText('今天的讲座很精彩，欢迎参加', {
        messageDate: '2026-12-10T08:00:00+08:00',
      }),
      [],
    );
  });

  it('builds a near-match candidate for the lecture recording', () => {
    const [candidate] = chatCandidatesFromResults(
      [{ date: '2026-12-10 08:46:51', snippet: LECTURE_SNIPPET }],
      { at: '2026-12-10T04:54:49Z', durationMs: 60 * 60 * 1000 },
    );
    assert.equal(candidate.source, 'dingtalk_chat');
    assert.equal(candidate.timing, 'near');
    assert.equal(candidate.gapMinutes, 5);
    assert.equal(candidate.confidence, 'medium');
    assert.equal(isAutoSelectable(candidate), true);
    assert.equal(candidate.autoSelect, true);
    assert.deepEqual(candidate.attendees, []);
    assert.equal(candidate.organizer, '李四cicy');
  });

  it('ignores announcements for a different day', () => {
    const candidates = chatCandidatesFromResults(
      [
        {
          date: '2026-12-09 08:46:51',
          snippet: '12月9日 12:00-12:50 讲座《昨天的分享》 地点：D410',
        },
      ],
      { at: '2026-12-10T04:54:49Z' },
    );
    assert.deepEqual(candidates, []);
  });
});
