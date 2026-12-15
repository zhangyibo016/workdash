import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ocrImage } from './ocr.js';

// The OCR helper shells out to a compiled macOS Vision binary. Tests only pin
// the contract that matters to callers: it degrades quietly instead of
// throwing, so a missing toolchain can never break attachment reading.
describe('ocrImage', () => {
  it('returns empty for empty / missing input', async () => {
    assert.equal(await ocrImage(Buffer.alloc(0)), '');
    assert.equal(await ocrImage(null), '');
    assert.equal(await ocrImage(undefined), '');
  });

  it('resolves to a string', async () => {
    const out = await ocrImage(Buffer.from('definitely-not-an-image'), {
      extension: 'png',
    });
    assert.equal(typeof out, 'string');
  });
});
