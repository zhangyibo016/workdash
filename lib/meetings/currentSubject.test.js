import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  matchSubjectFolder,
  resolveSubjectForRecording,
} from './currentSubject.js';

const SUBJECTS = ['语文-I', '数学-I', '体育-I'];

function schedule(entries, date = '2026-12-10') {
  return {
    weekStart: '2026-12-07',
    weekEnd: '2026-12-13',
    days: [{ date, dayName: '周四', entries }],
  };
}

function at(hour, minute) {
  return new Date(2026, 11, 10, hour, minute, 0);
}

const lesson = {
  name: '语文-I',
  start: '08:00',
  end: '08:40',
  isCourse: true,
  location: 'D413',
};

describe('resolveSubjectForRecording', () => {
  it('picks the lesson in progress at recording start', () => {
    const out = resolveSubjectForRecording(
      schedule([lesson]),
      at(8, 15),
      SUBJECTS,
    );
    assert.equal(out.state, 'in-class');
    assert.equal(out.reason, 'in-class');
    assert.equal(out.courseName, '语文-I');
    assert.equal(out.subject, '语文-I');
    assert.equal(out.matched, true);
    assert.equal(out.start, '08:00');
    assert.equal(out.end, '08:40');
    assert.equal(out.location, 'D413');
  });

  it('does not match a course name absent from the subject folders', () => {
    const out = resolveSubjectForRecording(
      schedule([{ ...lesson, name: '校本选修' }]),
      at(8, 15),
      SUBJECTS,
    );
    assert.equal(out.courseName, '校本选修');
    assert.equal(out.subject, null);
    assert.equal(out.matched, false);
  });

  it('returns no subject before the first class but reports the next one', () => {
    const out = resolveSubjectForRecording(
      schedule([lesson]),
      at(7, 30),
      SUBJECTS,
    );
    assert.equal(out.state, 'upcoming');
    assert.equal(out.reason, 'before-class');
    assert.equal(out.subject, null);
    assert.equal(out.next.name, '语文-I');
    assert.equal(out.next.start, '08:00');
  });

  it('returns no subject after the last class', () => {
    const out = resolveSubjectForRecording(
      schedule([lesson]),
      at(9, 0),
      SUBJECTS,
    );
    assert.equal(out.state, 'done');
    assert.equal(out.reason, 'after-class');
    assert.equal(out.subject, null);
  });

  it('distinguishes "no class today" from "snapshot does not cover today"', () => {
    const empty = resolveSubjectForRecording(schedule([]), at(8, 15), SUBJECTS);
    assert.equal(empty.state, 'no-class');
    assert.equal(empty.reason, 'no-class-today');

    const missing = resolveSubjectForRecording(
      schedule([lesson], '2026-12-11'),
      at(8, 15),
      SUBJECTS,
    );
    assert.equal(missing.state, 'no-data');
    assert.equal(missing.reason, 'no-schedule-data');
  });

  it('treats an unnamed course as in-class with no subject', () => {
    const out = resolveSubjectForRecording(
      schedule([{ ...lesson, name: '' }]),
      at(8, 15),
      SUBJECTS,
    );
    assert.equal(out.state, 'in-class');
    assert.equal(out.reason, 'course-unnamed');
    assert.equal(out.subject, null);
  });

  it('trims subject folder names before matching', () => {
    const out = resolveSubjectForRecording(schedule([lesson]), at(8, 15), [
      ' 语文-I ',
    ]);
    assert.equal(out.subject, ' 语文-I ');
    assert.equal(out.matched, true);
  });
});

describe('matchSubjectFolder', () => {
  it('ignores the space/hyphen difference between timetable and folders', () => {
    assert.equal(
      matchSubjectFolder('荣誉物理 I', ['荣誉物理-I']),
      '荣誉物理-I',
    );
    assert.equal(
      matchSubjectFolder('EL-高中English Win time', [
        'EL-高中English-Win-time',
      ]),
      'EL-高中English-Win-time',
    );
    assert.equal(
      matchSubjectFolder('荣誉预备微积分 G10 I', ['荣誉预备微积分-G10-I']),
      '荣誉预备微积分-G10-I',
    );
  });

  it('accepts a folder with an extra level suffix', () => {
    assert.equal(
      matchSubjectFolder('S Academic English 1', ['S-Academic-English-1-I']),
      'S-Academic-English-1-I',
    );
    assert.equal(matchSubjectFolder('语文 I', ['语文-I']), '语文-I');
  });

  it('does not match a different subject', () => {
    assert.equal(matchSubjectFolder('语文 I', ['数学-I']), null);
    assert.equal(matchSubjectFolder('语文 I', []), null);
    assert.equal(matchSubjectFolder('', ['语文-I']), null);
  });
});

describe('matchSubjectFolder with an explicit mapping', () => {
  it('prefers the mapped folder over the heuristic result', () => {
    assert.equal(
      matchSubjectFolder(
        'S Academic English 1',
        ['S-Academic-English-1-I', 'S-Academic-English-1'],
        { 'S Academic English 1': 'S-Academic-English-1' },
      ),
      'S-Academic-English-1',
    );
  });

  it('falls back when the mapped folder does not exist', () => {
    assert.equal(
      matchSubjectFolder('语文 I', ['语文-I'], { '语文 I': '已删除的科目' }),
      '语文-I',
    );
  });

  it('matches mapping keys case/punctuation-insensitively', () => {
    assert.equal(
      matchSubjectFolder('荣誉物理  i', ['荣誉物理-II'], {
        '荣誉物理 I': '荣誉物理-II',
      }),
      '荣誉物理-II',
    );
  });
});
