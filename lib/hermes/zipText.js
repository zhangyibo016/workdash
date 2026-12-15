/**
 * lib/hermes/zipText.js — 把 zip / epub 里的**文本成员**读成模型能读的正文。
 *
 * 为什么需要：云谷 `/api/preview_file` 对 `.zip` / `.epub` 不做转换，直接把原始
 * 字节回吐给我们（实测魔数是 `PK\x03\x04`，Content-Type 还谎报 image/png）。
 * 而提取器按扩展名走，见到 zip 就抛 `Unsupported file type: zip`，于是面板顶上
 * 显示「读不到」。实际数据里这类不是边角料：CS50 的 starter/tests 压缩包、
 * 《A Mind For Numbers》epub，都是作业本体。
 *
 * 为什么不引第三方 zip 库：只需读中央目录 + inflateRaw，node:zlib 够用；
 * 多一个依赖就多一次 lockfile 漂移和一轮镜像重建。
 *
 * 安全边界（压缩包是典型的放大攻击面）：
 * - 解压前先看声明大小，解压后再看实际字节，两道都限量；
 * - 成员数上限，超出的只进清单不进正文；
 * - 二进制成员按魔数/扩展名过滤，不把 png/pyc 的字节灌进模型上下文。
 */

import { inflateRawSync } from 'node:zlib';

import { HTML_EXTENSIONS, TEXT_EXTENSIONS } from './attachmentTypes';

/** 单个成员最多解压这么多字节（声明大小也按这个筛）。 */
const MAX_MEMBER_BYTES = 2 * 1024 * 1024;
/** 最多检视这么多成员，防止一个几万文件的包把 CPU 吃光。 */
const MAX_MEMBERS = 2000;
/** 拼出来的正文总长度上限；再长交给调用方的 truncateText。 */
const MAX_TOTAL_CHARS = 180_000;
/** 成员清单最多列几行（照片包、依赖包常有几百个成员，全列是噪声）。 */
const MANIFEST_LIST_MAX = 40;

/** epub / 网页 / 配置这类也该当文本读，TEXT_EXTENSIONS 里没有的全补在这里。 */
const EXTRA_TEXT = new Set([
  'xhtml',
  'opf',
  'ncx',
  'srt',
  'vtt',
  'ini',
  'toml',
  'cfg',
  'conf',
  'ipynb',
  'pyx',
  'cshtml',
  'vue',
  'scss',
  'less',
]);

const TEXT_UNION = new Set([
  ...TEXT_EXTENSIONS,
  ...HTML_EXTENSIONS,
  ...EXTRA_TEXT,
]);

function isTextMember(name) {
  const base = String(name).split(/[\\/]/).pop();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  return TEXT_UNION.has(base.slice(dot + 1).toLowerCase());
}

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

function looksBinary(chunk) {
  const limit = Math.min(chunk.length, 8000);
  for (let i = 0; i < limit; i += 1) {
    if (chunk[i] === 0) return true; // 文本文件不该出现 NUL
  }
  return false;
}

/**
 * 解析 zip 中央目录。ZIP64（大文件、几万条目）也支持，云谷上的 zip 常见超过 65535。
 *
 * @returns {{entries: Array<{name: string, method: number, compressedSize: number,
 *   uncompressedSize: number, localOffset: number, encrypted: boolean,
 *   directory: boolean}>, declaredTotal: number}}
 *   `declaredTotal` 是目录里声明的条目数；条目多于 MAX_MEMBERS 时 `entries` 只是
 *   前若干条，调用方要据此说明「还有多少没看」，不能假装读全了。
 */
export function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new Error('readZipEntries 需要 Buffer');
  }
  const eocd = findEocd(buffer);
  if (!eocd) {
    const error = new Error('不是可解析的 zip（找不到中央目录结尾记录）');
    error.code = 'not_zip';
    throw error;
  }

  let { totalEntries, cdOffset } = eocd;
  if (eocd.zip64) {
    totalEntries = eocd.zip64.totalEntries;
    cdOffset = eocd.zip64.cdOffset;
  }

  const entries = [];
  let cursor = cdOffset;
  const ceiling = Math.min(totalEntries, MAX_MEMBERS);

  for (let i = 0; i < ceiling && cursor + 46 <= buffer.length; i += 1) {
    if (buffer.readUInt32LE(cursor) !== SIG_CENTRAL) break; // 目录不完整就到此为止
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const method = buffer.readUInt16LE(cursor + 10);
    const flags = buffer.readUInt16LE(cursor + 8);
    let compressedSize = buffer.readUInt32LE(cursor + 20);
    let uncompressedSize = buffer.readUInt32LE(cursor + 24);
    let localOffset = buffer.readUInt32LE(cursor + 42);

    const extra = buffer.subarray(cursor + 46, cursor + 46 + extraLength);
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      const z64 = readZip64Extra(extra);
      if (z64) {
        if (uncompressedSize === 0xffffffff && z64.uncompressedSize != null) {
          uncompressedSize = z64.uncompressedSize;
        }
        if (compressedSize === 0xffffffff && z64.compressedSize != null) {
          compressedSize = z64.compressedSize;
        }
        if (localOffset === 0xffffffff && z64.localOffset != null) {
          localOffset = z64.localOffset;
        }
      }
    }

    const rawName = buffer.toString(
      'utf-8',
      cursor + 46,
      cursor + 46 + nameLength,
    );

    entries.push({
      name: rawName.replace(/\\/g, '/'),
      method,
      compressedSize,
      uncompressedSize,
      localOffset,
      encrypted: Boolean(flags & 0x1),
      directory: rawName.endsWith('/'),
    });

    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return { entries, declaredTotal: totalEntries };
}

function findEocd(buffer) {
  // EOCD 固定 22 字节 + 最多 65535 字节注释，所以从尾部 64KB 往里找
  const scanFrom = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= scanFrom; i -= 1) {
    if (buffer.readUInt32LE(i) !== SIG_EOCD) continue;
    const result = {
      totalEntries: buffer.readUInt16LE(i + 10),
      cdSize: buffer.readUInt32LE(i + 12),
      cdOffset: buffer.readUInt32LE(i + 16),
      zip64: null,
    };
    const needsZip64 =
      result.totalEntries === 0xffff || result.cdOffset === 0xffffffff;
    if (!needsZip64) return result;

    // ZIP64：EOCD 前 20 字节是 locator，再往前是 zip64 EOCD
    const locator = i - 20;
    if (locator >= 0 && buffer.readUInt32LE(locator) === SIG_EOCD64_LOCATOR) {
      const z64Offset = Number(buffer.readBigUInt64LE(locator + 8));
      if (
        z64Offset >= 0 &&
        z64Offset + 56 <= buffer.length &&
        buffer.readUInt32LE(z64Offset) === SIG_EOCD64
      ) {
        result.zip64 = {
          totalEntries: Number(buffer.readBigUInt64LE(z64Offset + 32)),
          cdSize: Number(buffer.readBigUInt64LE(z64Offset + 40)),
          cdOffset: Number(buffer.readBigUInt64LE(z64Offset + 48)),
        };
      }
    }
    return result;
  }
  return null;
}

/** ZIP64 扩展字段按声明顺序补 8 字节整数；只取我们关心的三个值。 */
function readZip64Extra(extra) {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const size = extra.readUInt16LE(cursor + 2);
    const body = cursor + 4;
    if (headerId === 0x0001 && size >= 8) {
      return {
        uncompressedSize: Number(extra.readBigUInt64LE(body)),
        compressedSize:
          size >= 16 ? Number(extra.readBigUInt64LE(body + 8)) : null,
        localOffset:
          size >= 24 ? Number(extra.readBigUInt64LE(body + 16)) : null,
      };
    }
    cursor += 4 + size;
  }
  return null;
}

/** 从本地头算出数据起点（本地头的名字/扩展长度与中央目录可能不同）。 */
function dataStart(buffer, entry) {
  const at = entry.localOffset;
  if (at < 0 || at + 30 > buffer.length) return -1;
  if (buffer.readUInt32LE(at) !== SIG_LOCAL) return -1;
  const nameLength = buffer.readUInt16LE(at + 26);
  const extraLength = buffer.readUInt16LE(at + 28);
  return at + 30 + nameLength + extraLength;
}

/**
 * 解出一个成员的内容（store 或 deflate）。方法不支持、超限、损坏都只返回 null
 * 并给出原因——压缩包常常十几个坏成员，不能让一个坏成员毁掉整份作业。
 */
export function inflateMember(buffer, entry) {
  if (entry.encrypted) return { text: null, why: '加密' };
  if (entry.directory) return { text: null, why: '目录' };
  if (entry.method !== 0 && entry.method !== 8) {
    return { text: null, why: `压缩方法 ${entry.method} 不支持` };
  }
  if (entry.uncompressedSize > MAX_MEMBER_BYTES) {
    return { text: null, why: '成员过大' };
  }
  const start = dataStart(buffer, entry);
  if (start < 0 || start + entry.compressedSize > buffer.length) {
    return { text: null, why: '偏移越界' };
  }
  const slice = buffer.subarray(start, start + entry.compressedSize);
  let out;
  try {
    out =
      entry.method === 0
        ? slice
        : inflateRawSync(slice, { maxOutputLength: MAX_MEMBER_BYTES });
  } catch {
    return { text: null, why: '解压失败' };
  }
  if (!isTextMember(entry.name) || looksBinary(out)) {
    return { text: null, why: '非文本' };
  }
  const raw = out.toString('utf-8');
  return {
    text: XHTML_HINTS.has(basenameExt(entry.name)) ? stripMemberHtml(raw) : raw,
    why: '',
  };
}

/**
 * zip / epub → 一份带清单的纯文本。
 *
 * @returns {{ text: string, manifest: Array<{name:string,bytes:number,note:string}>,
 *   memberCount: number, included: number, truncated: boolean }}
 */
export function extractZipText(buffer, { label = '' } = {}) {
  const { entries, declaredTotal } = readZipEntries(buffer);
  const manifest = [];
  const parts = [];
  let total = 0;
  let included = 0;
  let truncated = false;
  let omitted = 0;

  // 清单本身就是信息：实测 groq_offline.zip 里全是 .whl（没有文本成员），
  // 而作业要的恰恰是「这个离线包装了哪些东西」。所以二进制成员也列名，
  // 只列前 MANIFEST_LIST_MAX 个，避免照片包刷出几百行噪声。
  const noteMember = (name, bytes, note) => {
    if (manifest.length < MANIFEST_LIST_MAX)
      manifest.push({ name, bytes, note });
    else omitted += 1;
  };

  for (const entry of entries) {
    if (entry.directory) continue; // 空目录对模型没有信息量
    const { text, why } = inflateMember(buffer, entry);
    if (text == null) {
      noteMember(entry.name, entry.uncompressedSize, why || '未纳入');
      continue;
    }
    const body = text.trim();
    if (!body) {
      noteMember(entry.name, entry.uncompressedSize, '空文件');
      continue;
    }
    if (total + body.length > MAX_TOTAL_CHARS) {
      truncated = true;
      noteMember(entry.name, entry.uncompressedSize, '未纳入（总量已满）');
      continue;
    }
    total += body.length;
    included += 1;
    noteMember(entry.name, entry.uncompressedSize, '已纳入');
    parts.push(`----- ${entry.name} -----\n${body}`);
  }

  const inspected =
    declaredTotal > entries.length
      ? `${entries.length}/${declaredTotal} 个成员（其余超出 ${MAX_MEMBERS} 上限，未检视）`
      : `${declaredTotal} 个成员`;
  const summaryBase = `压缩包${label ? ` ${label}` : ''}：${inspected}，纳入 ${included} 个文本成员`;
  const summary =
    included === 0 && entries.length > 0
      ? `${summaryBase}。包里没有任何文本文件，下面只有成员清单，清单不等于内容`
      : summaryBase;

  const listed = manifest
    .map(
      (m) =>
        `  - ${m.name}（${formatBytes(m.bytes)}）${m.note === '已纳入' ? '' : ` — ${m.note}`}`,
    )
    .join('\n');
  const tail = omitted > 0 ? `\n  …另有 ${omitted} 个成员未列出` : '';

  const title = listed ? `${summary}\n\n成员清单：\n${listed}${tail}` : summary;

  return {
    text: [title, ...parts].join('\n\n').trim(),
    manifest,
    memberCount: declaredTotal,
    included,
    truncated,
  };
}

function basenameExt(name) {
  const base = String(name).split('/').pop();
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

const XHTML_HINTS = new Set(['html', 'htm', 'xhtml']);

/**
 * epub / 网页成员是 XHTML：直接灌原文的话，模型的上下文大半喂给了标签。
 * 这里只做最小剥离（与 extractContent.stripHtml 同思路的简化版）——不 import
 * 那边是为了避免 zipText ←→ extractContent 的循环依赖。
 */
function stripMemberHtml(text) {
  return text
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isZipBuffer(buffer) {
  // 只看开头的本地文件头；中央目录在文件尾部，不适合快速嗅探
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length > 4 &&
    buffer.readUInt32LE(0) === SIG_LOCAL
  );
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0B';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}
