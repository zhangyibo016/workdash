import test from 'node:test';
import assert from 'node:assert/strict';
import matter from 'gray-matter';

import {
  CATEGORY,
  MEETING_KIND,
  classifyCourse,
  classifyMeetingNote,
  inferMeetingKind,
} from './taxonomy.js';
import { runPass4Assemble } from './passes.js';

test('classifyCourse maps math aliases to one subject and course', () => {
  for (const course of [
    '荣誉预备微积分-G10-I',
    '荣誉预备微积分1',
    '数学（荣誉预备微积分-G10-I）',
  ]) {
    const result = classifyCourse(course);
    assert.equal(result.category, CATEGORY.SUBJECT);
    assert.equal(result.subject, '数学');
    assert.equal(result.course, '荣誉预备微积分-G10-I');
    assert.equal(result.needsReview, false);
  }
});

test('classifyCourse keeps non-academic activities out of subjects', () => {
  assert.equal(
    classifyCourse('EL-高中English-Win-time').category,
    CATEGORY.CCA,
  );
  assert.equal(classifyCourse('英语督导').category, CATEGORY.TUTORING);
  assert.equal(classifyCourse('英语听力').category, CATEGORY.OTHER);
  assert.equal(classifyCourse('英语班').category, CATEGORY.CLASS);

  for (const course of ['英语督导', '英语听力', '英语班']) {
    assert.equal(classifyCourse(course).subject, '');
  }
});

test('classifyCourse flags an unmapped course instead of inventing a subject', () => {
  const result = classifyCourse('未知课程-X');
  assert.equal(result.category, CATEGORY.OTHER);
  assert.equal(result.subject, '');
  assert.equal(result.course, '未知课程-X');
  assert.equal(result.needsReview, true);
});

test('inferMeetingKind uses course, lecture and task evidence', () => {
  assert.equal(inferMeetingKind({ courseMode: true }), MEETING_KIND.CLASSROOM);
  assert.equal(
    inferMeetingKind({ topic: 'AI and the future of learning lecture' }),
    MEETING_KIND.LECTURE,
  );
  assert.equal(
    inferMeetingKind({ topic: 'Weekly Sync', project: 'GBrain' }),
    MEETING_KIND.TASK,
  );
  assert.equal(
    inferMeetingKind({ topic: 'Someone called me' }),
    MEETING_KIND.OTHER,
  );
});

test('classifyMeetingNote gives meetings a kind but never a fake subject', () => {
  const result = classifyMeetingNote({
    courseMode: false,
    topic: 'English Win time sharing',
    meetingType: 'General',
  });
  assert.equal(result.meetingKind, MEETING_KIND.LECTURE);
  assert.equal(result.category, CATEGORY.CCA);
  assert.equal(result.subject, '');
});

test('classifyMeetingNote recognizes college guidance and training camps', () => {
  const college = classifyMeetingNote({
    courseMode: false,
    topic: 'Study Abroad College Planning Discussion',
    meetingType: '1:1',
  });
  assert.equal(college.category, CATEGORY.COLLEGE);
  assert.equal(college.meetingKind, MEETING_KIND.TASK);

  const camp = classifyMeetingNote({
    courseMode: false,
    topic: 'AI Astronomy Youth Research Training Camp',
    meetingType: 'General',
  });
  assert.equal(camp.category, CATEGORY.CCA);
});

test('classifyMeetingNote marks class-like titles as academic without a subject', () => {
  for (const topic of [
    'Loci Method Reading Lesson Instruction',
    'Memory Palace and Vocabulary Lesson',
    'NumPy Array Indexing and Broadcasting Tutorial',
  ]) {
    const result = classifyMeetingNote({
      courseMode: false,
      topic,
      meetingType: 'Other',
    });
    assert.equal(result.category, CATEGORY.SUBJECT);
    assert.equal(result.subject, '');
    assert.equal(result.needsReview, true);
    assert.equal(result.meetingKind, MEETING_KIND.CLASSROOM);
  }
});

test('runPass4Assemble writes canonical course frontmatter', () => {
  const markdown = runPass4Assemble({
    metadata: {
      date: '2026-11-03',
      type: 'General',
      topic: 'Memory methods',
      attendees: [],
      tags: [],
    },
    cleanedTranscript: 'speaker: hello',
    summaryZh: '这节课讲了记忆方法。',
    summaryEn: 'This lesson covered memory methods.',
    vaultContext: {},
    taskLinks: null,
    contract: null,
    analysis: null,
    subject: '荣誉预备微积分-G10-I',
  });

  const fm = matter(markdown).data;
  assert.equal(fm.type, 'lesson');
  assert.equal(fm.category, CATEGORY.SUBJECT);
  assert.equal(fm.subject, '数学');
  assert.equal(fm.course, '荣誉预备微积分-G10-I');
  assert.ok(fm.course_aliases.includes('预备微积分'));
  assert.deepEqual(fm.subjects, ['concepts/subject-math']);
  assert.equal(fm.taxonomy_version, 1);
  assert.equal(fm.Subject, '荣誉预备微积分-G10-I');
});

test('runPass4Assemble locks a confirmed attendee list', () => {
  const markdown = runPass4Assemble({
    metadata: {
      date: '2026-11-03',
      type: 'General',
      topic: 'Weekly Sync',
      attendees: ['Alex'],
      tags: [],
    },
    cleanedTranscript: 'Alex: hello',
    summaryZh: '周同步。',
    summaryEn: 'Weekly sync.',
    vaultContext: { people: ['Alex', 'Bob'], peopleAliases: {} },
    taskLinks: null,
    contract: null,
    analysis: null,
    confirmedAttendees: ['Bob'],
  });

  const fm = matter(markdown).data;
  assert.deepEqual(fm.attendees, ['[[Bob]]']);
  assert.equal(fm.attendees_confirmed, true);
});

test('runPass4Assemble locks an explicitly empty attendee list', () => {
  const markdown = runPass4Assemble({
    metadata: {
      date: '2026-11-03',
      type: 'General',
      topic: 'Weekly Sync',
      attendees: ['Alex'],
      tags: [],
    },
    cleanedTranscript: 'Alex: hello',
    summaryZh: '周同步。',
    summaryEn: 'Weekly sync.',
    vaultContext: { people: ['Alex', 'Bob'], peopleAliases: {} },
    taskLinks: null,
    contract: null,
    analysis: null,
    confirmedAttendees: [],
  });

  const fm = matter(markdown).data;
  assert.deepEqual(fm.attendees, []);
  assert.equal(fm.attendees_confirmed, true);
});

test('runPass4Assemble writes lowercase attendees and meeting kind', () => {
  const markdown = runPass4Assemble({
    metadata: {
      date: '2026-11-03',
      type: 'General',
      topic: 'Weekly Sync',
      attendees: ['Bob'],
      tags: [],
    },
    cleanedTranscript: 'Bob: hello',
    summaryZh: '周同步。',
    summaryEn: 'Weekly sync.',
    vaultContext: { people: ['Bob'] },
    taskLinks: null,
    contract: null,
    analysis: null,
  });

  const { data: fm, content: body } = matter(markdown);
  assert.equal(fm.type, 'meeting');
  assert.equal(fm.category, CATEGORY.OTHER);
  assert.equal(fm.meeting_kind, MEETING_KIND.TASK);
  assert.deepEqual(fm.attendees, ['[[Bob]]']);
  assert.deepEqual(fm.Attendees, ['[[Bob]]']);
  assert.equal(fm.Subject, '');
  assert.match(body, /## Attendees\n+- Bob\n/);
  assert.doesNotMatch(body, /## Attendees\n+- \[\[Bob\]\]/);
});
