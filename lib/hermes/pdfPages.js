/**
 * lib/hermes/pdfPages.js — 把 PDF 的某一页渲染成 PNG，交给**视觉模型**读。
 *
 * 为什么需要：线上 68 个附件里有 3 个是「没有文字层的 PDF」（扫描件、设计课的
 * 空白学习单、费孝通《美国人的性格》整本书），另有 6 个只有 150～250 字、内容
 * 其实长在图上。pdfjs 只能取文字层，取不到就报 `No extractable text found in
 * file`，面板于是显示「读不到」——可内容明明白白摆在图上。这类文件唯一的读法
 * 是把页面变成图片，走 image.attach_bytes 那条已经修通的图像通道，让模型自己看。
 *
 * 为什么用 poppler 而不是 pdfjs 画布：runner 镜像是 Alpine（musl），pdfjs 想要的
 * @napi-rs/canvas 原生绑定在镜像里装不上（容器启动日志里就有那句
 * `Cannot load "@napi-rs/canvas"` 的 warning），而 `apk add poppler-utils` 实测可用、
 * pdftoppm 出图也快。镜像本来就有 ffmpeg，spawn 外部程序是这个仓库已有的做法
 * （lib/readLaterAudio.js、lib/meetingPipeline/storage.js）。
 *
 * 渲染结果落盘缓存：面板每发一条消息都要重新取页面图，而一份扫描件可能几十页、
 * 原文件 40MB。没缓存的话每次都要重新下载 + 重新渲染。缓存目录按总量淘汰。
 *
 * 两个入口，对应两条通道：
 *   getScannedPages() —— MCP 工具 yungu_read_attachment 用：字节已经在手上，
 *     直接落盘缓存并渲染，返回 image block 给模型看；
 *   getRenderedPage() —— /api/yungu/attachment/[id]?page=N 用：面板逐页来取，
 *     命中上面的缓存就不用再下载。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { previewFileUrl } from '@/lib/yungu/client';

/** 一份 PDF 最多渲染几页给模型（再多上下文会爆，而作业要求通常在前几页）。 */
export const MAX_RENDER_PAGES = 6;
/** 渲染分辨率。110 DPI 够看清题干、表格线和小字批注，单页 PNG 约 300-800KB。 */
export const DEFAULT_DPI = 110;
/** 缓存目录总量上限，超了就从最旧的开始删。 */
export const CACHE_BUDGET_BYTES = 300 * 1024 * 1024;
/**
 * 「这页正文在图上」的判定阈值：平均每页字符数低于它就渲染页面图。
 *
 * 参考量：一页排满的中文/英文正文 1200-3000 字；幻灯片文字层约 200-600 字/页；
 * 扫描件的文字层只有扫描时顺手带的条码/页码，几乎为 0。取 120 是想让
 * 「空白学习单 + 几句印刷题干」这种也能触发，同时不误伤设计课那种 40 页课件
 * （实测 7014 字 / 40 页 ≈ 175 字/页，不触发）。
 */
export const SCANNED_CHARS_PER_PAGE = 120;

const RENDER_TIMEOUT_MS = 120_000;
const DOWNLOAD_TIMEOUT_MS = 90_000;
/** 与原 PDF 读取上限同数（lib/mcp/tools/yungu.js 的 MAX_READ_BYTES）。 */
const MAX_PDF_BYTES = 150 * 1024 * 1024;

export function cacheDir() {
  const root =
    process.env.YUNGU_DATA_DIR || path.join(os.homedir(), 'yungu-data');
  return path.join(root, 'page-cache');
}

/**
 * 缓存路径。id 只允许数字（云谷附件 id 就是数字），这同时挡掉了路径穿越。
 *
 * @param {string|number} attachmentId
 * @param {number|null} page 不给就只回 PDF 的路径
 */
export function cachePaths(attachmentId, page = null, dpi = DEFAULT_DPI) {
  const id = String(attachmentId);
  if (!/^\d{1,24}$/.test(id)) {
    const error = new Error(`附件 id 必须是数字，收到「${id}」`);
    error.code = 'bad_attachment_id';
    throw error;
  }
  const dir = cacheDir();
  const base = { dir, pdf: path.join(dir, `${id}.pdf`) };
  if (page == null) return base;
  const p = Math.floor(Number(page));
  if (!Number.isFinite(p) || p < 1) {
    const error = new Error(`页码必须从 1 开始，收到「${page}」`);
    error.code = 'bad_page';
    throw error;
  }
  return {
    ...base,
    png: path.join(dir, `${id}-p${p}-d${Math.floor(dpi)}.png`),
  };
}

/**
 * 按总量决定删哪些缓存文件（纯函数、不碰磁盘，便于穷举测试）。
 * 新的先留，装不下的进 remove。
 *
 * @param {Array<{path: string, bytes: number, mtimeMs: number}>} files
 * @returns {{remove: string[], keptBytes: number}}
 */
export function pruneByBudget(files, budgetBytes = CACHE_BUDGET_BYTES) {
  const sorted = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const remove = [];
  let keptBytes = 0;
  for (const file of sorted) {
    if (keptBytes + file.bytes <= budgetBytes) {
      keptBytes += file.bytes;
      continue;
    }
    remove.push(file.path);
  }
  return { remove, keptBytes };
}

async function pruneIfNeeded(dir) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch {
    return; // 目录还没建，没什么可清
  }
  const files = [];
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const stat = await fs.stat(full);
      if (stat.isFile()) {
        files.push({ path: full, bytes: stat.size, mtimeMs: stat.mtimeMs });
      }
    } catch {
      /* 并发的另一路已经删掉了，算了 */
    }
  }
  const { remove } = pruneByBudget(files);
  await Promise.all(
    remove.map((p) => fs.rm(p, { force: true }).catch(() => {})),
  );
}

/** 这份 PDF 值不值得渲染页面图（文字层太薄的都算，扫描件是其中极端情况）。 */
export function looksImageOnly({ chars = 0, pageCount = 0 } = {}) {
  if (!pageCount) return false;
  return chars / pageCount < SCANNED_CHARS_PER_PAGE;
}

/**
 * 拿到某页的 PNG（面板逐页取的那条路）。
 *
 * @returns {Promise<{buffer: Buffer, page: number, pageCount: number, fromCache: boolean}>}
 * @throws {Error} `.code = 'renderer_missing' | 'not_pdf' | 'too_large' |
 *   'page_out_of_range' | 'render_failed'`
 */
export async function getRenderedPage({
  attachmentId,
  page = 1,
  dpi = DEFAULT_DPI,
}) {
  const want = Math.max(1, Math.floor(Number(page) || 1));
  const { dir, pdf, png } = cachePaths(attachmentId, want, dpi);
  await fs.mkdir(dir, { recursive: true });

  let cached = null;
  try {
    cached = await fs.readFile(png);
  } catch {
    /* 没缓存，往下渲染 */
  }
  if (cached && cached.length) {
    // 页数只在需要说明「共几页」时才要；pdfinfo 挂了也不该让图出不来
    const pageCount = await readPageCount(pdf).catch(() => 0);
    return { buffer: cached, page: want, pageCount, fromCache: true };
  }

  const pdfPath = await ensurePdfCached(attachmentId, pdf);
  const pageCount = await readPageCount(pdfPath);
  if (want > pageCount) {
    const error = new Error(
      `这份 PDF 只有 ${pageCount} 页，要的是第 ${want} 页`,
    );
    error.code = 'page_out_of_range';
    throw error;
  }
  const buffer = await renderPage({ pdfPath, page: want, dpi });
  await writeAtomic(png, buffer);
  await pruneIfNeeded(dir).catch(() => {});
  return { buffer, page: want, pageCount, fromCache: false };
}

/**
 * 扫描件一次渲前 N 页（MCP 工具那条路）。字节已在手上，所以先落盘缓存，
 * 面板随后按页取时就直接命中，不用把原文件再下一遍。
 *
 * @returns {Promise<{pages: Array<{page: number, buffer: Buffer}>, pageCount: number,
 *   omitted: number}>}
 */
export async function getScannedPages({
  attachmentId,
  buffer,
  maxPages = MAX_RENDER_PAGES,
  dpi = DEFAULT_DPI,
} = {}) {
  const { dir, pdf } = cachePaths(attachmentId);
  await fs.mkdir(dir, { recursive: true });
  const pdfPath = await writeCachedPdf(pdf, buffer);
  const want = Math.max(1, Math.floor(maxPages));
  // 页图先查落盘缓存：面板每发一条消息都要重建作业简报，同一批扫描件会被一遍遍
  // 重渲；云谷同一个附件 id 的内容不会变，命中就可以直接用。
  const pages = [];
  const missing = [];
  for (let page = 1; page <= want; page += 1) {
    let cached = null;
    try {
      cached = await fs.readFile(cachePaths(attachmentId, page, dpi).png);
    } catch {
      /* 没缓存 */
    }
    if (cached && cached.length) pages.push({ page, buffer: cached });
    else missing.push(page);
  }
  // 已经有页图时，pdfinfo 坏了也可以忍（渲染器掉线不该把已有的图挡没）；
  // 一张都没凑到时必须把原因抛出去，否则调用方会收到「成功但 0 页」。
  let pageCount = 0;
  try {
    pageCount = await readPageCount(pdfPath);
  } catch (error) {
    if (!pages.length) throw error;
  }
  const fresh = [];
  for (const page of missing) {
    if (pageCount && page > pageCount) break;
    try {
      const png = await renderPage({ pdfPath, page, dpi });
      pages.push({ page, buffer: png });
      fresh.push({
        target: cachePaths(attachmentId, page, dpi).png,
        buffer: png,
      });
    } catch (error) {
      if (!pages.length) throw error;
      if (error.code === 'renderer_missing') break;
      // 一页坏掉不影响其它页：poppler 对畸形扫描件常见单页失败
      break;
    }
  }
  pages.sort((a, b) => a.page - b.page);
  await Promise.all(
    fresh.map((f) => writeAtomic(f.target, f.buffer).catch(() => {})),
  );
  if (fresh.length) await pruneIfNeeded(dir).catch(() => {});
  return {
    pages,
    pageCount,
    omitted: pageCount ? Math.max(0, pageCount - pages.length) : 0,
  };
}

/** 把已知是 PDF 的字节写进缓存（原子替换），返回路径。 */
export async function writeCachedPdf(pdfPath, buffer) {
  if (!buffer?.length || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    const error = new Error('这份文件不是 PDF，没法渲染成页图');
    error.code = 'not_pdf';
    throw error;
  }
  await writeAtomic(pdfPath, buffer);
  return pdfPath;
}

/**
 * 已经落盘的 PDF 字节（扫描件那一路写进去的）。读不到就返回 null。
 *
 * 存在的理由：`问 Hermes` 每发一条消息都要重建作业简报，而 readAttachment 每次
 * 都要从头下载附件再提取。38.8MB 的《美国人的性格》实测一趟 6.5 秒；这份字节既然
 * 已经躺在 page-cache 里，就没理由再去云谷拉一遍。只认 %PDF 开头的文件，所以不会
 * 把别的格式错当 PDF 交出去。
 */
export async function readCachedPdf(attachmentId) {
  let buffer = null;
  try {
    buffer = await fs.readFile(cachePaths(attachmentId).pdf);
  } catch {
    return null;
  }
  if (!buffer.length || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return null;
  }
  return buffer;
}

/** 原 PDF 的落盘缓存：有就直接用，没有才去云谷下载。 */
async function ensurePdfCached(attachmentId, pdfPath) {
  try {
    const stat = await fs.stat(pdfPath);
    if (stat.size > 0) return pdfPath;
  } catch {
    /* 没缓存 */
  }
  const chunks = [];
  let total = 0;
  try {
    const res = await fetch(previewFileUrl(attachmentId), {
      redirect: 'follow',
      headers: { accept: 'application/pdf,*/*' },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) {
      const error = new Error(`云谷附件上游返回 ${res.status}`);
      error.code = 'not_pdf';
      throw error;
    }
    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        const piece = Buffer.from(chunk);
        total += piece.byteLength;
        if (total > MAX_PDF_BYTES) {
          const error = new Error(
            `PDF ${Math.round(total / 1048576)}MB 超过渲染上限 ` +
              `${Math.round(MAX_PDF_BYTES / 1048576)}MB`,
          );
          error.code = 'too_large';
          throw error;
        }
        chunks.push(piece);
      }
    } else {
      const one = Buffer.from(await res.arrayBuffer());
      total = one.byteLength;
      chunks.push(one);
    }
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      const wrapped = new Error(
        `下载 PDF 超时（${Math.round(DOWNLOAD_TIMEOUT_MS / 1000)} 秒）`,
      );
      wrapped.code = 'download_failed';
      throw wrapped;
    }
    throw error;
  }
  const head = chunks[0] || Buffer.alloc(0);
  if (head.subarray(0, 5).toString('latin1') !== '%PDF-') {
    const error = new Error('上游给的不是 PDF，没法渲染成页图');
    error.code = 'not_pdf';
    throw error;
  }
  return writeCachedPdf(pdfPath, Buffer.concat(chunks, total));
}

/** pdfinfo 拿页数（和 pdftoppm 同属 poppler-utils）。 */
export async function readPageCount(pdfPath) {
  const out = await runBinary(
    process.env.PDFINFO_PATH || 'pdfinfo',
    [pdfPath],
    'pdfinfo',
  );
  const match = /^Pages:\s+(\d+)/m.exec(out.toString('utf-8'));
  if (!match) {
    const error = new Error('pdfinfo 没有给出页数');
    error.code = 'render_failed';
    throw error;
  }
  return Number(match[1]);
}

/**
 * 渲染一页。pdftoppm 的输出名带页码补零（页数不同位数不同），所以给它一个空的
 * 临时目录、只认里面那一张 png，不去猜文件名。
 */
export async function renderPage({ pdfPath, page, dpi = DEFAULT_DPI }) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'pdftoppm-'));
  try {
    await runBinary(
      process.env.PDFTOPPM_PATH || 'pdftoppm',
      [
        '-png',
        '-r',
        String(Math.floor(dpi)),
        '-f',
        String(page),
        '-l',
        String(page),
        '-singlefile',
        pdfPath,
        path.join(work, 'page'),
      ],
      'pdftoppm',
    );
    const names = await fs.readdir(work);
    const pngName = names.find((n) => n.endsWith('.png'));
    if (!pngName) {
      const error = new Error(
        `pdftoppm 没产出图片（临时目录里是 ${names.join(', ') || '空'}）`,
      );
      error.code = 'render_failed';
      throw error;
    }
    return await fs.readFile(path.join(work, pngName));
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

async function writeAtomic(fullPath, buffer) {
  const tmp = `${fullPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(tmp, buffer);
  try {
    await fs.rename(tmp, fullPath);
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw new Error(`写缓存失败：${fullPath}`);
  }
  return fullPath;
}

/**
 * 跑外部程序。ENOENT 一律收成 `renderer_missing`：镜像里没装 poppler 时调用方
 * 退化回原来的「读不到」并给出原因，而不是崩一条 500。
 */
async function runBinary(bin, args, label) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { timeout: RENDER_TIMEOUT_MS });
    const stdout = [];
    const stderr = [];
    let settled = false;
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (err?.code === 'ENOENT') {
        const error = new Error(`${label} 不可用（镜像里缺 poppler-utils）`);
        error.code = 'renderer_missing';
        reject(error);
      } else {
        reject(err);
      }
    });
    child.stdout.on('data', (d) => stdout.push(Buffer.from(d)));
    child.stderr.on('data', (d) => stderr.push(Buffer.from(d)));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve(Buffer.concat(stdout));
        return;
      }
      const detail = Buffer.concat(stderr)
        .toString('utf-8')
        .replace(/\s+/g, ' ')
        .slice(0, 180);
      const error = new Error(
        `${label} 退出码 ${code}${detail ? `：${detail}` : ''}`,
      );
      error.code = 'render_failed';
      reject(error);
    });
  });
}
