import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { looksImageOnly } from './pdfPages.js';
import {
  extractTextFromBuffer,
  isArchivePayload,
  stripHtml,
  truncateText,
  MAX_TEXT_CHARS,
} from './extractContent.js';

const buf = (s) => Buffer.from(s, 'utf-8');

/**
 * 手搓一个 **store 方法**（不压缩）的最小 zip：本地头 + 中央目录 + EOCD。
 * CRC 一律写 0 —— 读取器不校验 CRC（只为拿文本，不做完整性验证），
 * 这样测试里就不必再实现一遍 crc32。需要 deflate 的场合见 zipText.test.js。
 */
function storedZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, body] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf-8');
    const data = Buffer.from(body, 'utf-8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(0x0800, 8); // bit11 UTF-8
    local.writeUInt32LE(data.length, 20); // 压缩后 = 原样
    local.writeUInt32LE(data.length, 24);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(Buffer.concat([local, nameBuf, data]));

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));

    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

// The point of this module is that the HTTP extract route and the MCP
// attachment tools share ONE pipeline, so these cases pin the routing rules
// rather than any single caller.
/**
 * 只有结构、没有内容流的 PDF：页数读得出、一个字都读不出，正是线上那 3 个
 * 「扫描件」的抽象。pdfjs 认这份手写 xref（实测 1 页 / 3 页都解析成功）。
 */
function blankPdf(pages = 1) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>'];
  const kids = [];
  for (let i = 0; i < pages; i += 1) kids.push(`${3 + i} 0 R`);
  objects.push(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`);
  for (let i = 0; i < pages; i += 1) {
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>');
  }
  let body = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((content, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${content}\nendobj\n`;
  });
  const xrefAt = body.length;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  return Buffer.from(
    `${body}${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`,
    'latin1',
  );
}

describe('extractContent', () => {
  it('reads plain text by extension', async () => {
    const r = await extractTextFromBuffer(buf('hello world'), {
      filename: 'a.txt',
    });
    assert.equal(r.kind, 'text');
    assert.equal(r.text, 'hello world');
    assert.equal(r.truncated, false);
  });

  it('reads text when only the mime is known', async () => {
    const r = await extractTextFromBuffer(buf('# Title'), {
      filename: 'no-ext',
      mime: 'text/markdown',
    });
    assert.equal(r.text, '# Title');
  });

  it('strips HTML tags and scripts', async () => {
    const r = await extractTextFromBuffer(
      buf('<p>Hi <b>there</b></p><script>x()</script>'),
      { filename: 'a.html' },
    );
    assert.equal(r.kind, 'html');
    assert.ok(r.text.includes('Hi'));
    assert.ok(r.text.includes('there'));
    assert.ok(!r.text.includes('x()'));
  });

  it('returns images as bytes, not text', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const r = await extractTextFromBuffer(png, { filename: 'shot.png' });
    assert.equal(r.kind, 'image');
    assert.equal(r.text, '');
  });

  it('routes iWork through the PDF pipeline when the server served PDF', async () => {
    // A .pages file arrives as real PDF bytes (mime application/pdf). Feeding an
    // invalid PDF must not fall through to "unsupported" — it must attempt PDF
    // parsing, which is the whole fix.
    const err = await extractTextFromBuffer(buf('not-a-real-pdf'), {
      filename: '讲义.pages',
      mime: 'application/pdf',
    }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '应尝试 PDF 解析并报错');
    assert.notEqual(err.code, 'unsupported');
  });

  it('refuses media with code unsupported', async () => {
    await assert.rejects(
      extractTextFromBuffer(buf('x'), {
        filename: 'a.mp4',
        mime: 'video/mp4',
      }),
      (e) => e.code === 'unsupported',
    );
  });

  it('zip 字节走压缩包管道，即使 Content-Type 谎报 image/png', async () => {
    // 复刻线上实况：云谷 /api/preview_file 对 .zip 原样回吐字节，头里还写
    // image/png。以前这一步直接 unsupported，面板显示「读不到」。
    const zip = storedZip({
      'pset0.py': 'def square(x):\n    return x * x\n',
      'test_sample.py': 'def test_square():\n    assert square(4) == 16\n',
    });
    const r = await extractTextFromBuffer(zip, {
      filename: 'CS50P_PSet0_Local_Tests.zip',
      mime: 'image/png',
    });
    assert.equal(r.kind, 'zip');
    assert.match(r.text, /def square\(x\)/);
    assert.match(r.text, /test_sample\.py/);
  });

  it('压缩包解析失败给 zip_unparseable；只有二进制成员的包交清单', async () => {
    await assert.rejects(
      extractTextFromBuffer(buf('这根本不是 zip 的字节'), {
        filename: 'a.zip',
      }),
      (e) => e.code === 'zip_unparseable',
    );
    // 没有文本成员不等于「什么都没有」：包里有几张图、装了哪些包，本身就是作业信息
    const r = await extractTextFromBuffer(
      storedZip({ 'assets/logo.png': '\x89PNG\x00\x00\x01\x02\x03\x04' }),
      { filename: 'pics.zip' },
    );
    assert.equal(r.kind, 'zip');
    assert.match(r.text, /清单不等于内容/);
    assert.match(r.text, /assets\/logo\.png/);
    // 真正空的包什么都给不出，仍算读不到
    await assert.rejects(
      extractTextFromBuffer(storedZip({}), { filename: 'empty.zip' }),
      (e) => e.code === 'archive_no_text',
    );
  });

  it('OOXML 是 zip 但不归压缩包管道（LibreOffice 才能出正文）', () => {
    const zip = storedZip({ 'word/document.xml': '<w:t>hi</w:t>' });
    assert.equal(
      isArchivePayload(zip, 'docx'),
      false,
      'docx 不能被压缩包读取器抢走',
    );
    assert.equal(isArchivePayload(zip, 'epub'), true, 'raw epub 走压缩包');
    assert.equal(
      isArchivePayload(Buffer.from('%PDF-1.7\n'), 'epub'),
      false,
      '转成 PDF 的 epub 走 PDF',
    );
  });

  it('扫描件：报 empty 的同时交出页数，调用方据此决定渲染页面图', async () => {
    // 线上 3 个附件（费孝通《美国人的性格》、设计课空白学习单、Related readings）
    // 都是这一类：pdfjs 一个字也取不到。以前只有一句「No extractable text found
    // in file」，面板就永远停在「读不到」；现在把页数一起带出去，才有
    // 「渲染前几页给视觉模型看」这条路。
    const err = await extractTextFromBuffer(blankPdf(3), {
      filename: '2026设计第一课学习单 Blank worksheet.pdf',
      mime: 'application/pdf',
    }).then(
      (r) => new Error(`不该成功：${JSON.stringify(r)}`),
      (e) => e,
    );
    assert.equal(err.code, 'empty');
    assert.equal(err.pageCount, 3, '空文字层的 PDF 也要报得出页数');
    assert.equal(looksImageOnly({ chars: 0, pageCount: err.pageCount }), true);
    // 没有页数（比如空文本的 txt）不该被当成扫描件
    assert.equal(looksImageOnly({ chars: 0, pageCount: undefined }), false);
  });

  it('pageCount 只属于 PDF 管道，别的管道不给', async () => {
    const r = await extractTextFromBuffer(buf('作业要求：写三段话'), {
      filename: '要求.txt',
    });
    assert.equal(r.kind, 'text');
    assert.equal(
      'pageCount' in r,
      false,
      '非 PDF 不该带 pageCount，否则 0 会被当成「0 页」',
    );
  });

  it('treats whitespace-only text as empty', async () => {
    await assert.rejects(
      extractTextFromBuffer(Buffer.from('   '), { filename: 'a.txt' }),
      (e) => e.code === 'empty',
    );
  });

  it('truncateText caps and flags long input', () => {
    const r = truncateText('a'.repeat(MAX_TEXT_CHARS + 10));
    assert.equal(r.truncated, true);
    assert.equal(r.text.length, MAX_TEXT_CHARS);
    assert.equal(truncateText('short').truncated, false);
  });

  it('stripHtml collapses block tags to newlines', () => {
    assert.equal(stripHtml('<p>a</p><p>b</p>'), 'a\n b');
  });
});
