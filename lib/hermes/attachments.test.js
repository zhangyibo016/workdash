import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  fileToBase64,
  IMAGE_WS_ATTACH_MAX_BYTES,
  prepareAttachments,
  splitAttachments,
} from './attachments.js';

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_FILE_READER = globalThis.FileReader;

function makeFile(name, type, content = 'x') {
  // Real File instances: FormData.append requires a Blob-backed object.
  return new File([content], name, { type });
}

describe('splitAttachments', () => {
  it('splits images from everything else (no document lane)', () => {
    const files = [
      makeFile('a.png', 'image/png'),
      makeFile('b.pdf', 'application/pdf'),
      makeFile('c.jpg', 'image/jpeg'),
      makeFile('d.txt', 'text/plain'),
      makeFile('clip.mov', 'video/quicktime'),
      makeFile('no-extension', ''),
    ];
    const { images, files: rawFiles } = splitAttachments(files);
    assert.deepEqual(images.map((f) => f.name), ['a.png', 'c.jpg']);
    assert.deepEqual(rawFiles.map((f) => f.name), [
      'b.pdf',
      'd.txt',
      'clip.mov',
      'no-extension',
    ]);
  });
});

describe('fileToBase64', () => {
  afterEach(() => {
    globalThis.FileReader = ORIGINAL_FILE_READER;
  });

  it('strips the data URL prefix', async () => {
    globalThis.FileReader = class {
      readAsDataURL() {
        this.result = 'data:image/png;base64,QUJD';
        this.onload();
      }
    };
    const base64 = await fileToBase64(makeFile('a.png', 'image/png'));
    assert.equal(base64, 'QUJD');
  });

  it('rejects when the reader errors', async () => {
    globalThis.FileReader = class {
      readAsDataURL() {
        this.onerror();
      }
    };
    await assert.rejects(() => fileToBase64(makeFile('a.png', 'image/png')));
  });
});

describe('prepareAttachments', () => {
  beforeEach(() => {
    globalThis.FileReader = class {
      readAsDataURL() {
        this.result = 'data:image/png;base64,QUJD';
        this.onload();
      }
    };
  });

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    globalThis.FileReader = ORIGINAL_FILE_READER;
  });

  it('attaches images through the injected collaborator with RPC-shaped payloads', async () => {
    const attached = [];
    globalThis.fetch = async () => {
      throw new Error('extract endpoint must not be called for images');
    };
    const { attachmentBlocks, attachmentErrors } = await prepareAttachments(
      [makeFile('shot.png', 'image/png', 'abc')],
      {
        attachImage: async (image) => {
          attached.push(image);
        },
      },
    );
    assert.deepEqual(attached, [
      { content_base64: 'QUJD', filename: 'shot.png' },
    ]);
    assert.deepEqual(attachmentBlocks, []);
    assert.deepEqual(attachmentErrors, []);
  });

  it('routes large images over HTTP upload + path attach, not a base64 WS frame', async () => {
    const bigBytes = new Uint8Array(IMAGE_WS_ATTACH_MAX_BYTES + 1);
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/api/hermes/bootstrap')) {
        return new Response(
          JSON.stringify({
            token: 'tok',
            basePath: '/hermes',
            wsPath: '/hermes/api/ws',
            authRequired: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          path: '/home/u/.hermes/images/dashboard_1_big.png',
          bytes: bigBytes.length,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const attached = [];
    const attachedByPath = [];
    const { attachmentBlocks, attachmentErrors } = await prepareAttachments(
      [new File([bigBytes], 'big.png', { type: 'image/png' })],
      {
        attachImage: async (image) => attached.push(image),
        attachImagePath: async (path, filename) =>
          attachedByPath.push({ path, filename }),
      },
    );
    assert.deepEqual(attached, []);
    assert.deepEqual(attachedByPath, [
      {
        path: '/home/u/.hermes/images/dashboard_1_big.png',
        filename: 'big.png',
      },
    ]);
    assert.deepEqual(attachmentBlocks, []);
    assert.deepEqual(attachmentErrors, []);
    const uploadCall = calls.find((c) => c.url === '/hermes/api/chat/image-upload');
    assert.ok(uploadCall, 'dashboard HTTP upload endpoint not called');
    assert.equal(uploadCall.init.headers.get('X-Hermes-Session-Token'), 'tok');
  });

  it('collects a large-image failure without aborting the other files', async () => {
    const bigBytes = new Uint8Array(IMAGE_WS_ATTACH_MAX_BYTES + 1);
    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/hermes/bootstrap')) {
        return new Response(
          JSON.stringify({
            token: 'tok',
            basePath: '/hermes',
            wsPath: '/hermes/api/ws',
            authRequired: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ detail: 'Image is too large; cap is 25 MB' }),
        { status: 413, headers: { 'content-type': 'application/json' } },
      );
    };
    const bigPathCalls = [];
    const smallAttached = [];
    const { attachmentErrors } = await prepareAttachments(
      [
        new File([bigBytes], 'big.png', { type: 'image/png' }),
        makeFile('small.png', 'image/png', 'x'),
      ],
      {
        attachImage: async (image) => smallAttached.push(image),
        attachImagePath: async (path) => bigPathCalls.push(path),
      },
    );
    assert.equal(smallAttached.length, 1, 'small image keeps the WS path');
    assert.equal(bigPathCalls.length, 0);
    assert.equal(attachmentErrors.length, 1);
    assert.match(attachmentErrors[0], /^big\.png: 413: /);
    assert.match(attachmentErrors[0], /Image is too large/);
  });

  it('stages documents as raw files instead of extracting text', async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      const target = String(url);
      calls.push(target);
      if (target.includes('/api/hermes/bootstrap')) {
        return new Response(
          JSON.stringify({
            token: 'tok',
            basePath: '/hermes',
            wsPath: '/hermes/api/ws',
            authRequired: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          path: '/home/u/.hermes/uploads/notes.pdf',
          staged_upload: { path: '/home/u/.hermes/uploads/notes.pdf' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const attached = [];
    const { attachmentBlocks, attachmentErrors } = await prepareAttachments(
      [makeFile('notes.pdf', 'application/pdf')],
      {
        attachFile: async (file) => {
          attached.push(file);
          return { ref_text: '@file:uploads/notes.pdf' };
        },
      },
    );
    assert.ok(
      !calls.some((url) => url.includes('/attachments/extract')),
      'documents must not be sent to the text extractor',
    );
    assert.equal(attached.length, 1);
    assert.match(attachmentBlocks[0], /\[Attached file: notes\.pdf\]/);
    assert.match(attachmentBlocks[0], /@file:uploads\/notes\.pdf/);
    assert.deepEqual(attachmentErrors, []);
  });

  it('stages non-document binaries through /api/chat/file-upload + file.attach', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      calls.push({ url: target, init });
      if (target.includes('/api/hermes/bootstrap')) {
        return new Response(
          JSON.stringify({
            token: 'tok',
            basePath: '/hermes',
            wsPath: '/hermes/api/ws',
            authRequired: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          path: '/home/u/.hermes/uploads/upload_1.mov',
          staged_upload: { path: '/home/u/.hermes/uploads/upload_1.mov' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const attached = [];
    const { attachmentBlocks, attachmentErrors } = await prepareAttachments(
      [makeFile('可立拍26-12-05_02-30.MOV', 'video/quicktime', 'video-bytes')],
      {
        attachFile: async (file) => {
          attached.push(file);
          return { ref_text: '@file:uploads/可立拍26-12-05_02-30.MOV' };
        },
      },
    );
    assert.deepEqual(attached, [
      {
        name: '可立拍26-12-05_02-30.MOV',
        path: '/home/u/.hermes/uploads/upload_1.mov',
        staged_upload: { path: '/home/u/.hermes/uploads/upload_1.mov' },
      },
    ]);
    assert.equal(attachmentBlocks.length, 1);
    assert.match(attachmentBlocks[0], /\[Attached file: 可立拍/);
    assert.match(attachmentBlocks[0], /@file:uploads\//);
    assert.deepEqual(attachmentErrors, []);
    const upload = calls.find((c) => c.url === '/hermes/api/chat/file-upload');
    assert.ok(upload, 'chat file upload endpoint not called');
    assert.equal(upload.init.method, 'POST');
    assert.equal(upload.init.headers.get('X-Hermes-Session-Token'), 'tok');
  });

  it('reuses an upload already staged from the composer drop', async () => {
    const file = makeFile('dropped.mov', 'video/quicktime', 'video-bytes');
    globalThis.fetch = async () => {
      throw new Error('must not upload twice');
    };
    const attached = [];
    const { attachmentErrors } = await prepareAttachments([file], {
      stagedUploads: new Map([
        [
          file,
          Promise.resolve({
            path: '/home/u/.hermes/uploads/dropped.mov',
            staged_upload: {
              path: '/home/u/.hermes/uploads/dropped.mov',
              profile_home: '/home/u/.hermes',
            },
          }),
        ],
      ]),
      attachFile: async (payload) => {
        attached.push(payload);
        return { ref_text: '@file:uploads/dropped.mov' };
      },
    });
    assert.deepEqual(attachmentErrors, []);
    assert.deepEqual(attached, [
      {
        name: 'dropped.mov',
        path: '/home/u/.hermes/uploads/dropped.mov',
        staged_upload: {
          path: '/home/u/.hermes/uploads/dropped.mov',
          profile_home: '/home/u/.hermes',
        },
      },
    ]);
  });

  it('collects per-file failures without aborting the other files', async () => {
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('/api/hermes/bootstrap')) {
        return new Response(
          JSON.stringify({
            token: 'tok',
            basePath: '/hermes',
            wsPath: '/hermes/api/ws',
            authRequired: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: 'upload exploded' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    };
    const { attachmentBlocks, attachmentErrors } = await prepareAttachments(
      [
        makeFile('bad.png', 'image/png'),
        makeFile('bad.pdf', 'application/pdf'),
      ],
      {
        attachImage: async () => {
          throw new Error('rpc down');
        },
        attachFile: async () => ({ ref_text: '@file:uploads/bad.pdf' }),
      },
    );
    assert.deepEqual(attachmentBlocks, []);
    assert.equal(attachmentErrors.length, 2);
    assert.match(attachmentErrors[0], /^bad\.png: rpc down$/);
    assert.match(attachmentErrors[1], /^bad\.pdf: 500: /);
  });

  it('reports the raw-upload failure when the gateway returns no error field', async () => {
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('/api/hermes/bootstrap')) {
        return new Response(
          JSON.stringify({
            token: 'tok',
            basePath: '/hermes',
            wsPath: '/hermes/api/ws',
            authRequired: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('', {
        status: 413,
        headers: { 'content-type': 'application/json' },
      });
    };
    const { attachmentErrors } = await prepareAttachments(
      [makeFile('big.pdf', 'application/pdf')],
      { attachFile: async () => ({ ref_text: '@file:uploads/big.pdf' }) },
    );
    assert.match(attachmentErrors[0], /^big\.pdf: 413: $/);
  });
});
