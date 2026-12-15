import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatDuration, recordingFilename } from './recording.js';

describe('formatDuration', () => {
  it('formats under an hour as mm:ss', () => {
    assert.equal(formatDuration(0), '00:00');
    assert.equal(formatDuration(65_000), '01:05');
    assert.equal(formatDuration(3_599_000), '59:59');
  });

  it('adds hours once the take passes an hour', () => {
    assert.equal(formatDuration(3_600_000), '1:00:00');
    assert.equal(formatDuration(3_725_000), '1:02:05');
  });

  it('never returns a negative duration', () => {
    assert.equal(formatDuration(-5000), '00:00');
    assert.equal(formatDuration(null), '00:00');
  });
});

describe('recordingFilename', () => {
  it('embeds the local recording start time', () => {
    assert.equal(
      recordingFilename(new Date(2026, 11, 10, 8, 5), 'webm'),
      '课堂录音 2026-12-10 08-05.webm',
    );
  });

  it('honours the recorder extension and strips a leading dot', () => {
    assert.equal(
      recordingFilename(new Date(2026, 0, 2, 14, 30), '.m4a'),
      '课堂录音 2026-01-02 14-30.m4a',
    );
  });

  it('falls back to a plain name for an invalid date', () => {
    assert.equal(recordingFilename('not-a-date', 'webm'), '课堂录音.webm');
  });
});
