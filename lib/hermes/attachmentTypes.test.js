import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXTRACTABLE_EXTENSIONS,
  extractRouteFor,
  hasExtension,
  isArchive,
  isExtractable,
  isImage,
  previewsAsPdf,
} from './attachmentTypes.js';

// The bug this module exists to prevent: the Yungu assignment page kept its own
// allowlist, it drifted 31 formats behind the extractor, and Hermes was told
// "paste this yourself" about files we could already read. These tests pin the
// two sides together.
describe('attachmentTypes', () => {
  it('extract route handles every extension the allowlist advertises', () => {
    const unrouted = [...EXTRACTABLE_EXTENSIONS].filter(
      (ext) => extractRouteFor(ext) === null,
    );
    assert.deepEqual(
      unrouted,
      [],
      `extract endpoint has no pipeline for: ${unrouted.join(', ')}`,
    );
  });

  it('accepts the formats that used to be refused by the client', () => {
    // The 31-format drift, as a regression guard.
    for (const ext of [
      'ppt',
      'pptx',
      'odt',
      'ods',
      'odp',
      'doc',
      'xls',
      'html',
      'htm',
      'markdown',
      'log',
      'tsv',
      'json',
      'xml',
      'yaml',
      'yml',
      'sql',
      'py',
    ]) {
      assert.equal(isExtractable(ext), true, `${ext} should be extractable`);
    }
  });

  it('still refuses media and containers we cannot inflate', () => {
    for (const ext of ['mp4', 'mp3', 'rar', '7z', 'exe', '']) {
      assert.equal(
        isExtractable(ext),
        false,
        `${ext} should not be extractable`,
      );
    }
  });

  it('压缩包和电子书可读：走 archive 管道，由 zipText 取正文', () => {
    // 反例就是线上真实卡住的附件：CS50 的 PSet starter/tests 是 .zip，
    // 《A Mind For Numbers》是 .epub，两者以前都只会在面板上显示「读不到」。
    for (const ext of ['zip', 'epub', 'cbz', 'ZIP', '.epub']) {
      assert.equal(isExtractable(ext), true, `${ext} 现在应该可读`);
      assert.equal(extractRouteFor(ext), 'archive');
      assert.equal(isArchive(ext), true);
    }
  });

  it('images are attached, never extracted', () => {
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp']) {
      assert.equal(isImage(ext), true);
      assert.equal(
        isExtractable(ext),
        false,
        'an image would 415 the extractor',
      );
    }
  });

  it('is case- and dot-insensitive', () => {
    // extOf() already strips the dot, but a raw filename should not matter,
    // and a server-supplied ".PDF" must not fall through to "unsupported".
    for (const variant of ['PDF', '.pdf', 'Pdf', '.PDF']) {
      assert.equal(
        isExtractable(variant),
        true,
        `${variant} should be extractable`,
      );
      assert.equal(extractRouteFor(variant), 'pdf');
    }
    assert.equal(isImage('PNG'), true);
  });

  it('a name that merely contains a known extension is not accepted', () => {
    // extOf() takes the LAST segment, so notes.docx.exe is 'exe'.
    assert.equal(isExtractable('exe'), false);
  });

  it('hasExtension normalises the same way', () => {
    assert.equal(hasExtension('.TXT', EXTRACTABLE_EXTENSIONS), true);
    assert.equal(hasExtension(undefined, EXTRACTABLE_EXTENSIONS), false);
    assert.equal(hasExtension('', EXTRACTABLE_EXTENSIONS), false);
  });

  it('picks the right pipeline per family', () => {
    assert.equal(extractRouteFor('pdf'), 'pdf');
    assert.equal(extractRouteFor('htm'), 'html');
    assert.equal(extractRouteFor('tsv'), 'text');
    assert.equal(extractRouteFor('docx'), 'office');
    assert.equal(extractRouteFor('png'), null);
    assert.equal(extractRouteFor('mp4'), null);
  });

  it('knows which types the proxy hands back as PDF', () => {
    // The bug: iWork files came back from the proxy as PDF bytes with no extract
    // route of their own, so the client refused them before download.
    for (const ext of [
      'pdf',
      'docx',
      'xlsx',
      'pptx',
      'odt',
      'pages',
      'numbers',
      'key',
      'epub',
    ]) {
      assert.equal(previewsAsPdf(ext), true, `${ext} should be PDF-readable`);
    }
    for (const ext of ['txt', 'md', 'png', 'mp4', 'zip', '']) {
      assert.equal(previewsAsPdf(ext), false, `${ext} is not served as PDF`);
    }
    assert.equal(previewsAsPdf('.PAGES'), true);
  });
});
