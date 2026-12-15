import test from 'node:test';
import assert from 'node:assert/strict';

// config (and therefore the ASR module) validates S3 credentials at import.
process.env.MEETING_S3_ACCESS_KEY ||= 'test-access-key';
process.env.MEETING_S3_SECRET_KEY ||= 'test-secret-key';
process.env.MEETING_ASR_PROVIDER = 'local';

const { resolveAsrProvider, asrSseUrl, transcriptTextFromSse } = await import(
  './asr.js'
);

test('asrSseUrl keeps the configured base URL instead of switching to /v1', () => {
  assert.equal(
    asrSseUrl('https://api.stepfun.com/step_plan/v1'),
    'https://api.stepfun.com/step_plan/v1/audio/asr/sse',
  );
  assert.equal(
    asrSseUrl('https://api.stepfun.com/v1/'),
    'https://api.stepfun.com/v1/audio/asr/sse',
  );
  assert.equal(
    asrSseUrl('https://host/step_plan/v1/audio/asr/sse'),
    'https://host/step_plan/v1/audio/asr/sse',
  );
  assert.equal(asrSseUrl(''), '');
});

test('transcriptTextFromSse returns the final text and surfaces errors', () => {
  const raw =
    'data: {"type":"transcript.text.delta","delta":"你好"}\n\n' +
    'data: {"type":"transcript.text.done","text":"你好世界"}\n\n';
  assert.equal(transcriptTextFromSse(raw), '你好世界');
  assert.throws(
    () =>
      transcriptTextFromSse(
        'data: {"type":"error","message":"bad audio"}\n\n',
      ),
    /bad audio/,
  );
});

test('resolveAsrProvider falls back to the env provider when the slot is empty', async () => {
  const resolved = await resolveAsrProvider();
  assert.equal(resolved.provider, 'local');
  assert.equal(resolved.source, 'env:local');
});
