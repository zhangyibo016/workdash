import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

// config (and therefore storage) validates S3 credentials at import time.
process.env.MEETING_S3_ACCESS_KEY ||= 'test-access-key';
process.env.MEETING_S3_SECRET_KEY ||= 'test-secret-key';

const { streamForS3 } = await import('./storage.js');

function tinyChunkStream(totalBytes, chunkBytes) {
  let sent = 0;
  return new Readable({
    read() {
      if (sent >= totalBytes) {
        this.push(null);
        return;
      }
      const size = Math.min(chunkBytes, totalBytes - sent);
      sent += size;
      this.push(Buffer.alloc(size, 1));
    },
  });
}

async function collect(stream) {
  const pieces = [];
  for await (const piece of stream) pieces.push(piece);
  return pieces;
}

test('streamForS3 coalesces tiny network chunks above the SDK 8 KiB floor', async () => {
  // 5 MiB delivered as 1 KiB reads: exactly what a real request body looks like.
  const pieces = await collect(streamForS3(tinyChunkStream(5 * 1024 * 1024, 1024)));

  assert.ok(pieces.length > 1);
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0);
  assert.equal(total, 5 * 1024 * 1024);

  for (const piece of pieces.slice(0, -1)) {
    assert.ok(
      piece.length >= 8192,
      `non-final piece was ${piece.length} bytes (< 8192)`,
    );
  }
});

test('streamForS3 keeps total bytes intact and only the tail may be small', async () => {
  const total = 1024 * 1024 + 7;
  const pieces = await collect(streamForS3(tinyChunkStream(total, 4096)));

  assert.equal(
    pieces.reduce((sum, piece) => sum + piece.length, 0),
    total,
  );
  // Node merges buffered pushes when read() is called without a size, so only
  // the SDK's actual constraint matters: every non-final piece must be >= 8 KiB.
  for (const piece of pieces.slice(0, -1)) {
    assert.ok(piece.length >= 8192, `non-final piece was ${piece.length} bytes`);
  }
});

test('streamForS3 delivers large reads without re-splitting below the floor', async () => {
  const total = 20 * 1024 * 1024;
  const pieces = await collect(streamForS3(tinyChunkStream(total, 12 * 1024 * 1024)));

  assert.equal(
    pieces.reduce((sum, piece) => sum + piece.length, 0),
    total,
  );
  for (const piece of pieces.slice(0, -1)) {
    assert.ok(piece.length >= 8192, `non-final piece was ${piece.length} bytes`);
  }
});

test('streamForS3 forwards inbound stream errors instead of crashing', async () => {
  const source = new Readable({ read() {} });
  const body = streamForS3(source);
  const failure = new Error('aborted');
  failure.code = 'ECONNRESET';

  const rejection = new Promise((resolve) => body.on('error', resolve));
  source.destroy(failure);

  assert.equal((await rejection).code, 'ECONNRESET');
});
