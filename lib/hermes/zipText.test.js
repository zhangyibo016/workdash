import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';

import { extractZipText, isZipBuffer, readZipEntries } from './zipText.js';

/**
 * 手写 zip：不依赖任何压缩工具，成员要么 store 要么 deflateRaw，
 * 与云谷回吐的包结构一致（本地头 + 中央目录 + EOCD）。
 */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(members, { declaredTotal, cdEntries } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const member of members) {
    const nameBuf = Buffer.from(member.name, 'utf-8');
    const data = member.data ?? Buffer.alloc(0);
    const method = member.method ?? 8;
    const payload = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 8); // bit11 = UTF-8 文件名
    local.writeUInt16LE(method, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt16LE(19814, 14);
    local.writeUInt32LE(crc, 16);
    local.writeUInt32LE(payload.length, 20);
    local.writeUInt32LE(data.length, 24);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(Buffer.concat([local, nameBuf, payload]));

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(19814, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(member.overlapSize ?? payload.length, 20);
    central.writeUInt32LE(member.overlapUncompressed ?? data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));

    offset += 30 + nameBuf.length + payload.length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(cdEntries ?? members.length, 8);
  eocd.writeUInt16LE(declaredTotal ?? members.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const text = (s) => Buffer.from(s, 'utf-8');

describe('zipText', () => {
  it('把文本成员拼成正文，二进制只进清单', () => {
    const zip = makeZip([
      { name: 'pset0.py', data: text('def square(x):\n    return x * x\n') },
      {
        name: 'test_sample.py',
        data: text('def test_square():\n    assert square(4) == 16\n'),
      },
      {
        name: 'assets/logo.png',
        data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]),
      },
    ]);

    const out = extractZipText(zip, { label: 'CS50P_PSet0.zip' });
    assert.equal(out.included, 2);
    assert.equal(out.memberCount, 3);
    assert.match(out.text, /----- pset0\.py -----/);
    assert.match(out.text, /def square\(x\)/);
    assert.match(out.text, /test_sample\.py/);
    assert.match(
      out.text,
      /assets\/logo\.png.*— 非文本/,
      '二进制成员进清单（让人知道包里有啥）',
    );
    assert.ok(
      !out.text.includes('----- assets/logo.png -----'),
      '但绝不能成为一个正文段落',
    );
    assert.match(out.text, /纳入 2 个文本成员/);
  });

  it('清单只列前 40 个成员，其余报数不刷行', () => {
    const members = [];
    for (let i = 0; i < 45; i += 1) {
      members.push({
        name: `img/${i}.bin`,
        data: Buffer.from([0x00, 0x01, 0x02, 0x03]),
      });
    }
    const out = extractZipText(makeZip(members));
    assert.equal(out.included, 0);
    assert.match(out.text, /清单不等于内容/, '要写明这不是正文');
    assert.match(out.text, /另有 5 个成员未列出/);
  });

  it('store 与 deflate 两种方法都读得到', () => {
    const zip = makeZip([
      { name: 'stored.txt', data: text('stored 内容'), method: 0 },
      { name: 'deflated.txt', data: text('deflated 内容'), method: 8 },
    ]);
    const out = extractZipText(zip);
    assert.match(out.text, /stored 内容/);
    assert.match(out.text, /deflated 内容/);
  });

  it('epub：XHTML 成员剥掉标签，mimetype 之类不算正文', () => {
    const zip = makeZip([
      { name: 'mimetype', data: text('application/epub+zip') },
      {
        name: 'OEBPS/content.opf',
        data: text(
          '<?xml version="1.0"?><package><metadata><title>思维</title></metadata></package>',
        ),
      },
      {
        name: 'OEBPS/ch1.xhtml',
        data: text(
          '<html><body><h1>第一章</h1><p>专注与<div>发散</div></p><style>p{color:red}</style></body></html>',
        ),
      },
    ]);
    const out = extractZipText(zip, { label: 'book.epub' });
    assert.match(out.text, /第一章/);
    assert.match(out.text, /发散/);
    assert.ok(!out.text.includes('<h1>'), '标签该被剥掉');
    assert.ok(!out.text.includes('color:red'), 'style 内容不该进正文');
  });

  it('目录条目与反斜杠路径：归一成 / 且不进正文', () => {
    const zip = makeZip([
      { name: 'src/', data: Buffer.alloc(0) },
      { name: 'src\\main.py', data: text('print("hi")') },
    ]);
    const out = extractZipText(zip);
    assert.equal(out.included, 1);
    assert.match(out.text, /----- src\/main\.py -----/, 'Windows 分隔符要归一');
    assert.ok(!out.text.includes('----- src/ -----'), '空目录不该成为一个段落');
  });

  it('声明过大的成员只记清单，不解压（zip 炸弹防线）', () => {
    const zip = makeZip([
      { name: 'tiny.txt', data: text('ok') },
      {
        name: 'huge.txt',
        data: text('x'),
        overlapUncompressed: 9 * 1024 * 1024,
      },
    ]);
    const out = extractZipText(zip);
    assert.equal(out.included, 1);
    assert.match(out.text, /huge\.txt/);
    assert.match(out.text, /成员过大/);
  });

  it('看起来像文本但含 NUL 的成员按非文本处理', () => {
    const zip = makeZip([
      { name: 'fake.txt', data: Buffer.from([104, 105, 0, 1, 2, 3]) },
      { name: 'real.txt', data: text('real') },
    ]);
    const out = extractZipText(zip);
    assert.equal(out.included, 1);
    assert.match(out.text, /real/);
  });

  it('一个坏成员不毁掉整包：不支持的方法只记原因', () => {
    const zip = makeZip([
      { name: 'bzip.md', data: text('# 标题'), method: 12 },
      { name: 'good.md', data: text('# 能读') },
    ]);
    const out = extractZipText(zip);
    assert.equal(out.included, 1);
    assert.match(out.text, /不支持/);
    assert.match(out.text, /能读/);
  });

  it('成员数超过上限时如实说明「还有多少没看」', () => {
    const zip = makeZip(
      [
        { name: 'a.py', data: text('a = 1') },
        { name: 'b.py', data: text('b = 2') },
      ],
      { declaredTotal: 3000, cdEntries: 2 },
    );
    const out = extractZipText(zip);
    assert.equal(
      out.memberCount,
      3000,
      'memberCount 用声明值，不能谎报只看了 2 个',
    );
    assert.match(out.text, /2\/3000 个成员（其余超出 2000 上限，未检视）/);
  });

  it('非 zip 字节给出 not_zip，isZipBuffer 判定准确', () => {
    const pdf = Buffer.from('%PDF-1.7\n%%EOF\n');
    assert.equal(isZipBuffer(pdf), false);
    assert.equal(
      isZipBuffer(makeZip([{ name: 'a.txt', data: text('a') }])),
      true,
    );
    assert.equal(isZipBuffer(Buffer.alloc(0)), false);
    assert.throws(() => readZipEntries(pdf), /zip|解析|中央目录/);
  });

  it('中央目录残缺时停在第一个坏签名，不抛异常', () => {
    // EOCD 完好但声明 50 条、实际只有 1 条目录记录：走到尾部会撞上非目录签名，
    // 这时要停下并交出已读到的成员，而不是抛异常（截断的上传里很常见）
    const zip = makeZip([{ name: 'a.txt', data: text('a') }]);
    zip.writeUInt16LE(50, zip.length - 22 + 10);
    const { entries, declaredTotal } = readZipEntries(zip);
    assert.equal(declaredTotal, 50);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, 'a.txt');
  });

  it('readZipEntries 报告 encrypted / directory 标记', () => {
    const zip = makeZip([
      { name: 'dir/', data: Buffer.alloc(0) },
      { name: 'secret.txt', data: text('x') },
    ]);
    const { entries, declaredTotal } = readZipEntries(zip);
    assert.equal(declaredTotal, 2);
    assert.equal(entries.find((e) => e.name === 'dir/').directory, true);
    assert.equal(entries.find((e) => e.name === 'secret.txt').encrypted, false);
  });
});
