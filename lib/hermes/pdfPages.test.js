import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  CACHE_BUDGET_BYTES,
  MAX_RENDER_PAGES,
  SCANNED_CHARS_PER_PAGE,
  cachePaths,
  getRenderedPage,
  getScannedPages,
  looksImageOnly,
  pruneByBudget,
  readCachedPdf,
  readPageCount,
  renderPage,
  writeCachedPdf,
} from './pdfPages.js';

// 这个模块存在的理由：线上 3 个附件是「没有文字层的 PDF」，提取注定为空，只能把
// 页面渲染成图片给模型看。宿主上没有 poppler，所以真实的 pdftoppm 只能靠假程序
// 覆盖「参数怎么拼、产物怎么找、缓存怎么命中」，真渲染留给部署后的线上验证。

let dataDir;
let fakeBinDir;
const savedEnv = { ...process.env };

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yunghu-data-'));
  fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fakepoppler-'));
  process.env.YUNGU_DATA_DIR = dataDir;
});

after(async () => {
  for (const key of ['YUNGU_DATA_DIR', 'PDFTOPPM_PATH', 'PDFINFO_PATH']) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await fs.rm(dataDir, { recursive: true, force: true });
  await fs.rm(fakeBinDir, { recursive: true, force: true });
});

/** 写一个假外部程序，用来在没有 poppler 的机器上验证参数与产物处理。 */
async function fakeBinary(name, script) {
  const full = path.join(
    fakeBinDir,
    `${name}-${Math.random().toString(36).slice(2, 8)}`,
  );
  await fs.writeFile(full, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return full;
}

/** 假 pdftoppm：最后一个参数是输出前缀，产出 `<prefix>.png`。 */
function fakePdftoppm(body = 'FAKEPNGBYTES') {
  return fakeBinary(
    'pdftoppm',
    `prefix=""
for a in "$@"; do prefix="$a"; done
printf '%s' '${body}' > "$prefix.png"`,
  );
}

function fakePdfinfo(pages) {
  return fakeBinary('pdfinfo', `echo "Pages:           ${pages}"`);
}

async function useFakes({ pages = 4, pdftoppm } = {}) {
  process.env.PDFINFO_PATH = await fakePdfinfo(pages);
  process.env.PDFTOPPM_PATH = pdftoppm || (await fakePdftoppm());
}

/** 只有结构、没有内容流的 PDF：pdfjs 读得到页数、读不出任何字。 */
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

describe('pruneByBudget（纯函数）', () => {
  it('装得下就一个都不删', () => {
    const files = [
      { path: 'a', bytes: 10, mtimeMs: 1 },
      { path: 'b', bytes: 20, mtimeMs: 2 },
    ];
    const r = pruneByBudget(files, 100);
    assert.deepEqual(r.remove, []);
    assert.equal(r.keptBytes, 30);
  });

  it('装不下时先删最旧的（mtime 小的）', () => {
    const files = [
      { path: 'old', bytes: 40, mtimeMs: 1 },
      { path: 'new', bytes: 40, mtimeMs: 99 },
      { path: 'mid', bytes: 40, mtimeMs: 50 },
    ];
    const r = pruneByBudget(files, 90);
    assert.deepEqual(r.remove, ['old']);
    assert.equal(r.keptBytes, 80);
  });

  it('刚好等于预算算装得下（边界）', () => {
    const files = [
      { path: 'a', bytes: 50, mtimeMs: 2 },
      { path: 'b', bytes: 50, mtimeMs: 1 },
    ];
    assert.deepEqual(pruneByBudget(files, 100).remove, []);
    assert.deepEqual(pruneByBudget(files, 99).remove, ['b']);
  });

  it('单个文件就超预算时不会把自己留成无限大', () => {
    const files = [{ path: 'huge', bytes: CACHE_BUDGET_BYTES + 1, mtimeMs: 1 }];
    assert.deepEqual(pruneByBudget(files).remove, ['huge']);
  });

  it('空目录返回空，且不改入参顺序', () => {
    assert.deepEqual(pruneByBudget([]), { remove: [], keptBytes: 0 });
    const files = [
      { path: 'x', bytes: 1, mtimeMs: 5 },
      { path: 'y', bytes: 1, mtimeMs: 9 },
    ];
    pruneByBudget(files, 1);
    assert.equal(files[0].path, 'x', '不能原地排序调用方的数组');
  });
});

describe('cachePaths', () => {
  it('数字 id 才认，路径穿越挡掉', () => {
    assert.match(cachePaths('10926744').pdf, /10926744\.pdf$/);
    for (const bad of [
      '../../etc/passwd',
      '10926744; rm -rf /',
      '',
      'abc',
      '1.5',
    ]) {
      assert.throws(
        () => cachePaths(bad),
        (e) => e.code === 'bad_attachment_id',
        `"${bad}" 不该被当成 id`,
      );
    }
  });

  it('页码从 1 起，且 dpi 进文件名', () => {
    const p = cachePaths('12', 3, 96);
    assert.match(p.png, /12-p3-d96\.png$/);
    for (const bad of [0, -1, 'x']) {
      assert.throws(
        () => cachePaths('12', bad),
        (e) => e.code === 'bad_page',
      );
    }
  });

  it('缓存根跟着 YUNGU_DATA_DIR 走（compose 挂的就是这个卷）', () => {
    assert.equal(
      cachePaths('1').pdf.startsWith(path.join(dataDir, 'page-cache')),
      true,
    );
  });
});

describe('looksImageOnly', () => {
  it('没有页数就不下判断', () => {
    assert.equal(looksImageOnly({ chars: 0, pageCount: 0 }), false);
  });

  it('按每页字数而不是总字数判', () => {
    // 一份 6 页扫描件总共 500 字 = 83 字/页 → 该渲染
    assert.equal(looksImageOnly({ chars: 500, pageCount: 6 }), true);
    // 同样 500 字只有一页 = 正常短通知 → 不该渲染
    assert.equal(looksImageOnly({ chars: 500, pageCount: 1 }), false);
  });

  it('边界：正好等于阈值不算图片型', () => {
    const n = SCANNED_CHARS_PER_PAGE;
    assert.equal(looksImageOnly({ chars: n, pageCount: 1 }), false);
    assert.equal(looksImageOnly({ chars: n - 1, pageCount: 1 }), true);
  });
});

describe('渲染失败要给出可分诊的原因', () => {
  it('二进制不存在 = renderer_missing（调用方退回原来的「读不到」，不崩 500）', async () => {
    process.env.PDFINFO_PATH = path.join(fakeBinDir, 'no-such-pdfinfo');
    await assert.rejects(readPageCount('/tmp/whatever.pdf'), (e) => {
      assert.equal(e.code, 'renderer_missing');
      return true;
    });
  });

  it('非零退出 = render_failed，并带上 stderr 片段', async () => {
    process.env.PDFTOPPM_PATH = await fakeBinary(
      'pdftoppm',
      'echo "bad xref" 1>&2; exit 99',
    );
    await assert.rejects(
      renderPage({ pdfPath: '/tmp/whatever.pdf', page: 1 }),
      (e) => {
        assert.equal(e.code, 'render_failed');
        assert.match(e.message, /bad xref/);
        assert.match(e.message, /退出码 99/);
        return true;
      },
    );
  });

  it('退出 0 但没产出图片，也算 render_failed（不能交个 undefined 出去）', async () => {
    process.env.PDFTOPPM_PATH = await fakeBinary('pdftoppm', 'true');
    await assert.rejects(
      renderPage({ pdfPath: '/tmp/whatever.pdf', page: 1 }),
      (e) => e.code === 'render_failed',
    );
  });

  it('不是 PDF 的字节不进缓存', async () => {
    const target = path.join(dataDir, 'notpdf.pdf');
    await assert.rejects(
      writeCachedPdf(target, Buffer.from('PK\x03\x04 这是 zip')),
      (e) => e.code === 'not_pdf',
    );
    await assert.rejects(fs.stat(target));
  });
});

describe('readCachedPdf（简报不再重下大 PDF）', () => {
  it('扫描件渲染过一轮之后，第二趟从盘上拿字节', async () => {
    await useFakes({ pages: 2 });
    const id = '900201';
    const bytes = blankPdf(2);
    await getScannedPages({ attachmentId: id, buffer: bytes });
    const back = await readCachedPdf(id);
    assert.equal(back.length, bytes.length);
    assert.equal(back.subarray(0, 5).toString('latin1'), '%PDF-');
  });

  it('没缓存 / 缓存里不是 PDF 都返回 null（不能把 zip 当 PDF 交出去）', async () => {
    assert.equal(await readCachedPdf('900202'), null);
    const p = cachePaths('900203');
    await fs.mkdir(p.dir, { recursive: true });
    await fs.writeFile(p.pdf, 'PK\x03\x04 不是 PDF');
    assert.equal(await readCachedPdf('900203'), null);
    await fs.writeFile(cachePaths('900204').pdf, '');
    assert.equal(await readCachedPdf('900204'), null, '空文件不算缓存');
  });
});

describe('getScannedPages（MCP 那条路：字节已在手上）', () => {
  it('按页数渲染前 N 页，并把页图写进缓存供面板逐页取', async () => {
    await useFakes({ pages: 4 });
    const out = await getScannedPages({
      attachmentId: '900001',
      buffer: blankPdf(4),
    });
    assert.equal(out.pageCount, 4);
    assert.deepEqual(
      out.pages.map((p) => p.page),
      [1, 2, 3, 4],
    );
    assert.equal(out.omitted, 0);
    assert.equal(out.pages[0].buffer.toString(), 'FAKEPNGBYTES');
    // 落盘缓存：面板随后 ?page=2 应当直接命中，不再下载原文件
    const cached = cachePaths('900001', 2);
    assert.ok((await fs.readFile(cached.png)).length > 0);
  });

  it('第二趟直接吃页图缓存，不再调渲染器（面板每条消息都要重建简报）', async () => {
    await useFakes({ pages: 5 });
    const id = '900005';
    const first = await getScannedPages({
      attachmentId: id,
      buffer: blankPdf(5),
    });
    assert.equal(first.pages.length, 5);
    // 把两个假程序撤掉：还能交出 5 页，说明真的走的是缓存
    process.env.PDFTOPPM_PATH = path.join(fakeBinDir, 'gone');
    process.env.PDFINFO_PATH = path.join(fakeBinDir, 'gone');
    const again = await getScannedPages({
      attachmentId: id,
      buffer: blankPdf(5),
    });
    assert.deepEqual(
      again.pages.map((p) => p.page),
      [1, 2, 3, 4, 5],
    );
    // pdfinfo 没了就报不出总页数，但已有 5 页图照样交得出去 —— 这正是要的行为
    assert.equal(again.pageCount, 0);
    assert.equal(again.omitted, 0);
  });

  it('页数超过上限时只渲前 6 页，并如实报还剩几页', async () => {
    await useFakes({ pages: 40 });
    const out = await getScannedPages({
      attachmentId: '900002',
      buffer: blankPdf(40),
    });
    assert.equal(out.pages.length, MAX_RENDER_PAGES);
    assert.equal(out.pageCount, 40);
    assert.equal(out.omitted, 34);
  });

  it('第一页就渲染失败时抛错，不交一份「有 0 页」的成功结果', async () => {
    await useFakes({ pages: 3 });
    process.env.PDFTOPPM_PATH = await fakeBinary('pdftoppm', 'exit 7');
    await assert.rejects(
      getScannedPages({ attachmentId: '900003', buffer: blankPdf(3) }),
      (e) => e.code === 'render_failed',
    );
  });

  it('渲染器缺失要一路透传出去（面板据此退回原报错）', async () => {
    process.env.PDFINFO_PATH = path.join(fakeBinDir, 'gone');
    process.env.PDFTOPPM_PATH = path.join(fakeBinDir, 'gone');
    await assert.rejects(
      getScannedPages({ attachmentId: '900004', buffer: blankPdf(2) }),
      (e) => e.code === 'renderer_missing',
    );
  });
});

describe('getRenderedPage（面板逐页取的那条路）', () => {
  it('命中缓存时不再调渲染器，也不再下载', async () => {
    await useFakes({ pages: 3 });
    const id = '900101';
    const p = cachePaths(id, 2);
    await fs.mkdir(p.dir, { recursive: true });
    // 原 PDF 先铺好：这条分支才走得到「本地渲染」，宿主上没有云谷会话
    await fs.writeFile(p.pdf, blankPdf(3));

    const first = await getRenderedPage({ attachmentId: id, page: 2 });
    assert.equal(first.fromCache, false, '第一趟没缓存，必然要渲染');
    assert.equal(first.buffer.toString(), 'FAKEPNGBYTES');
    assert.equal(first.pageCount, 3);

    // 页图落盘后，把两个假程序全撤掉：出图不该再依赖渲染器
    process.env.PDFTOPPM_PATH = path.join(fakeBinDir, 'gone');
    process.env.PDFINFO_PATH = path.join(fakeBinDir, 'gone');
    const again = await getRenderedPage({ attachmentId: id, page: 2 });
    assert.equal(again.fromCache, true);
    assert.equal(again.buffer.toString(), 'FAKEPNGBYTES');
    assert.equal(again.pageCount, 0, 'pdfinfo 没了也不该挡住出图');
  });

  it('页码超出实际页数时报 page_out_of_range，而不是给一张空白图', async () => {
    await useFakes({ pages: 2 });
    const id = '900102';
    const p = cachePaths(id);
    await fs.mkdir(p.dir, { recursive: true });
    await fs.writeFile(p.pdf, blankPdf(2));
    await assert.rejects(
      getRenderedPage({ attachmentId: id, page: 9 }),
      (e) => {
        assert.equal(e.code, 'page_out_of_range');
        assert.match(e.message, /只有 2 页/);
        return true;
      },
    );
  });
});
