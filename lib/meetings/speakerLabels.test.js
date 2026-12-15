import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildClusterLabels,
  labelTranscriptWithSpeakers,
} from './speakerLabels.js';

const diarization = {
  clusters: [
    { cluster: 0, matched: true, display_name: '李四' },
    { cluster: 1, matched: true, display_name: '张三' },
    { cluster: 2, matched: false, display_name: null },
  ],
  segments: [
    { cluster: 0, start: 0, end: 5 },
    { cluster: 1, start: 5, end: 10 },
    { cluster: 2, start: 10, end: 15 },
  ],
};

test('buildClusterLabels prefers matched names and numbers unknowns', () => {
  const labels = buildClusterLabels(diarization);
  assert.equal(labels.get(0), '李四');
  assert.equal(labels.get(1), '张三');
  assert.equal(labels.get(2), '说话人1');
});

test('labelTranscriptWithSpeakers aligns turns by overlap', () => {
  const text = labelTranscriptWithSpeakers({
    asrSegments: [
      { start: 0.2, end: 2.5, text: '我们先看第一项' },
      { start: 2.6, end: 4.8, text: '再确认一下时间' },
      { start: 5.1, end: 7.5, text: '好的，我这边没问题' },
      { start: 10.2, end: 12.0, text: '第三个人说的' },
    ],
    diarization,
  });
  assert.equal(
    text,
    '李四：我们先看第一项再确认一下时间\n\n张三：好的，我这边没问题\n\n说话人1：第三个人说的',
  );
});

test('unknown voices are renumbered in transcript order', () => {
  const text = labelTranscriptWithSpeakers({
    asrSegments: [
      { start: 10.2, end: 12, text: '先说话的未知人' },
      { start: 0.2, end: 2, text: '后出现的未知人' },
    ],
    diarization: {
      clusters: [
        { cluster: 0, matched: false },
        { cluster: 2, matched: false },
      ],
      segments: [
        { cluster: 0, start: 0, end: 5 },
        { cluster: 2, start: 10, end: 15 },
      ],
    },
  });
  assert.equal(text, '说话人1：先说话的未知人\n\n说话人2：后出现的未知人');
});

test('turns outside the diarized window stay unlabeled', () => {
  const text = labelTranscriptWithSpeakers({
    asrSegments: [
      { start: 0.2, end: 2.5, text: '在场内' },
      { start: 40, end: 42, text: '分轨没覆盖到这里' },
    ],
    diarization,
  });
  assert.equal(text, '李四：在场内\n\n分轨没覆盖到这里');
});

test('a turn spanning several speakers is left unlabeled', () => {
  const text = labelTranscriptWithSpeakers({
    asrSegments: [
      { start: 0.2, end: 9.8, text: '两个人连着说的一段' },
      { start: 10.2, end: 12.0, text: '这个只有一个人' },
    ],
    diarization,
  });
  assert.equal(text, '两个人连着说的一段\n\n说话人1：这个只有一个人');
});

test('returns null when no turn overlaps diarization', () => {
  assert.equal(
    labelTranscriptWithSpeakers({
      asrSegments: [{ start: 60, end: 62, text: '后期内容' }],
      diarization,
    }),
    null,
  );
});
