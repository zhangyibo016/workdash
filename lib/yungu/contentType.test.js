import test from 'node:test';
import assert from 'node:assert/strict';
import { detectContentType, extensionOf, stemOf } from './contentType.js';

const buf = (...bytes) => Buffer.from(bytes);
const ascii = (s) => Buffer.from(s, 'latin1');

test('extensionOf: 取小写后缀，正确处理无后缀和隐藏文件', () => {
  assert.equal(extensionOf('作业.PAGES'), 'pages');
  assert.equal(extensionOf('a/b/c.docx'), 'docx');
  assert.equal(extensionOf('noext'), '');
  assert.equal(extensionOf('trailing.'), '');
  assert.equal(extensionOf('.hidden'), '');
  assert.equal(extensionOf(''), '');
  assert.equal(extensionOf(undefined), '');
});

test('PDF 魔数优先于扩展名——预览 .docx 其实是 PDF', () => {
  // 代理的预览路径就是这种情况：名字写着 .docx，字节是 PDF。
  // 必须返回 application/pdf，否则 <iframe> 不会渲染而是当成下载。
  assert.equal(
    detectContentType(ascii('%PDF-1.7\n'), 'docx'),
    'application/pdf',
  );
  assert.equal(
    detectContentType(ascii('%PDF-1.4'), 'pages'),
    'application/pdf',
  );
});

test('ZIP 魔数按扩展名细分：pages / numbers / docx / xlsx / epub / zip', () => {
  const zip = buf(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00);
  // 这几个底层都是 ZIP，只靠魔数分不出来，必须看扩展名。
  assert.equal(detectContentType(zip, 'pages'), 'application/vnd.apple.pages');
  assert.equal(
    detectContentType(zip, 'numbers'),
    'application/vnd.apple.numbers',
  );
  assert.equal(detectContentType(zip, 'key'), 'application/vnd.apple.keynote');
  assert.equal(
    detectContentType(zip, 'docx'),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  );
  assert.equal(
    detectContentType(zip, 'xlsx'),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  assert.equal(detectContentType(zip, 'epub'), 'application/epub+zip');
  assert.equal(detectContentType(zip, 'zip'), 'application/zip');
  // 没登记的 ZIP 后缀不该被瞎猜成某种 Office 类型。
  assert.equal(detectContentType(zip, 'unknownzip'), 'application/zip');
});

test('图片魔数', () => {
  assert.equal(
    detectContentType(
      buf(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
      'png',
    ),
    'image/png',
  );
  assert.equal(
    detectContentType(buf(0xff, 0xd8, 0xff, 0xe0), 'jpg'),
    'image/jpeg',
  );
  assert.equal(detectContentType(ascii('GIF89a......'), 'gif'), 'image/gif');
  assert.equal(detectContentType(ascii('RIFF____WEBP'), 'webp'), 'image/webp');
});

test('MP4 的 ftyp box 在偏移 4，不在文件头', () => {
  assert.equal(
    detectContentType(buf(0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70), 'mp4'),
    'video/mp4',
  );
});

test('OSS 那个 multipart/form-data 谎报绝不能被转发', () => {
  const zip = buf(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00);
  // 未登记的后缀 + 谎报的 header：宁可给 octet-stream 也不能给 multipart，
  // 否则浏览器会把 .pages 当成表单数据。
  assert.equal(
    detectContentType(zip, 'weird', 'multipart/form-data'),
    'application/zip',
  );
  // 纯文本、无法识别的魔数：也必须挡掉 multipart。
  assert.equal(
    detectContentType(ascii('random junk'), 'weird', 'multipart/form-data'),
    'application/octet-stream',
  );
});

test('可信的上游 header 只在魔数和扩展名都认不出时才用', () => {
  assert.equal(
    detectContentType(ascii('random junk'), 'weird', 'text/plain'),
    'text/plain',
  );
  // 扩展名优先于 header：.md 是 markdown，即便上游说自己是 PDF 也别信。
  assert.equal(
    detectContentType(ascii('random junk'), 'md', 'application/pdf'),
    'text/markdown; charset=utf-8',
  );
});

test('空输入不抛异常，退回 octet-stream', () => {
  assert.equal(
    detectContentType(Buffer.alloc(0), ''),
    'application/octet-stream',
  );
  assert.equal(detectContentType(null, ''), 'application/octet-stream');
  assert.equal(
    detectContentType(undefined, undefined, null),
    'application/octet-stream',
  );
});

test('音频魔数：ID3 标签和裸 MPEG 帧', () => {
  assert.equal(
    detectContentType(ascii('ID3\x04\x00\x00'), 'mp3'),
    'audio/mpeg',
  );
  assert.equal(
    detectContentType(buf(0xff, 0xfb, 0x90, 0x00), 'mp3'),
    'audio/mpeg',
  );
});

test('stemOf：去掉扩展名，只保留文件名', () => {
  assert.equal(stemOf('GradientDescent_Lecture_CN.pptx'), 'GradientDescent_Lecture_CN');
  // 名字里带点、带路径都不能把目录或中间的点当成扩展名切掉
  assert.equal(stemOf('a.b.c.docx'), 'a.b.c');
  assert.equal(stemOf('/tmp/我的 作业.pdf'), '我的 作业');
  assert.equal(stemOf('README'), 'README');
  assert.equal(stemOf('.gitignore'), '.gitignore');
  assert.equal(stemOf(''), '');
});
