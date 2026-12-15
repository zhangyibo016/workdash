/**
 * lib/hermes/extractContent.js — turn attachment bytes into model-readable
 * content, shared by the HTTP extract route and the MCP tools so the two can
 * never disagree about what is readable.
 *
 * The route (`/api/hermes/attachments/extract`) used to own this logic inline,
 * which meant the MCP surface had no way to read an attachment at all: the only
 * tool that touched bytes (`yungu_download_attachment`) dumped them to disk as
 * a binary the agent could not read. Extracting here lets both callers reuse
 * one pipeline.
 *
 * Pipeline selection is driven by the *response*, not just the name. The Yungu
 * proxy converts Office/iWork/EPUB to PDF before the bytes leave the server, so
 * a `.pages` arrives as `application/pdf` and must go through the PDF
 * extractor. Conversely a raw OOXML upload (no conversion) still routes to the
 * Office converter, which is why extension and mime are both consulted.
 */

import config from '@/lib/config';
import { extractZipText, isZipBuffer } from './zipText';
import {
  extractRouteFor,
  hasExtension,
  HTML_EXTENSIONS,
  OFFICE_EXTENSIONS,
  TEXT_EXTENSIONS,
  isImage,
  previewsAsPdf,
} from './attachmentTypes';

export const MAX_TEXT_CHARS = 200_000;

/**
 * Strip tags from an HTML body. The requirement HTML is authored in an editor
 * and can be ~70 KB of nested table markup, which would otherwise swamp the
 * model's context.
 */
export function stripHtml(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|section|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * PDF 文字层提取。
 *
 * 除了文字还要交回 `pageCount`：调用方要靠「平均每页几个字」判断这份 PDF 的内容
 * 其实长在图上（扫描件、只有几句题干的学习单），那种情况只能渲染成页面图给视觉
 * 模型看，见 lib/hermes/pdfPages.js 的 looksImageOnly。
 *
 * @returns {Promise<{text: string, pageCount: number}>}
 */
export async function extractPdfText(buffer) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loadingTask = getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
  });
  const doc = await loadingTask.promise;
  try {
    const parts = [];
    for (let page = 1; page <= doc.numPages; page += 1) {
      const pageObj = await doc.getPage(page);
      const content = await pageObj.getTextContent();
      parts.push(content.items.map((item) => item.str).join(' '));
    }
    return { text: parts.join('\n\n').trim(), pageCount: doc.numPages };
  } finally {
    await loadingTask.destroy();
  }
}

export async function convertViaLibreOffice(buffer, filename) {
  const response = await fetch(
    `${config.libreofficeConverterUrl}/convert-upload`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(filename),
      },
      body: buffer,
      signal: AbortSignal.timeout(150_000),
    },
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.success === false) {
    throw new Error(
      payload.error || `Document converter failed (${response.status})`,
    );
  }
  const text = String(payload.text || '');
  return payload.format === 'html' ? stripHtml(text) : text.trim();
}

export function truncateText(text) {
  if (text.length <= MAX_TEXT_CHARS) {
    return { text, truncated: false };
  }
  return { text: text.slice(0, MAX_TEXT_CHARS), truncated: true };
}

function extensionOfName(name) {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop();
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/**
 * 这份字节该不该按「压缩包」读。
 *
 * 判定只看字节，不看扩展名，唯一例外是 OOXML：`.docx/.xlsx/.pptx` 本身也是 zip，
 * 但它们的管道是 LibreOffice（能出正文和表格结构），交给压缩包读取器只会拿到
 * 一堆 `word/document.xml` 标签，是倒退。
 *
 * @param {Buffer} buffer
 * @param {string} ext 已归一（小写、无点）的扩展名
 */
export function isArchivePayload(buffer, ext = '') {
  return isZipBuffer(buffer) && !hasExtension(ext, OFFICE_EXTENSIONS);
}

/**
 * Extract model-readable content from raw bytes.
 *
 * @returns {Promise<{ kind: 'pdf'|'zip'|'html'|'text'|'office'|'image', text: string,
 *   truncated: boolean, pageCount?: number }>}
 *   For images `text` is '' — the caller decides whether to forward the bytes
 *   to a vision model.
 * @throws {Error} with `.code = 'unsupported' | 'empty' | 'extract_failed' |
 *   'zip_unparseable' | 'archive_no_text'`
 */
export async function extractTextFromBuffer(
  buffer,
  { filename = 'attachment', mime = '', extension } = {},
) {
  const ext = String(extension ?? extensionOfName(filename))
    .replace(/^\./, '')
    .toLowerCase();
  const mimeType = String(mime || '').toLowerCase();
  const route = extractRouteFor(ext);
  // 判定以字节为准：云谷对 .zip / .epub 不做转换，原样回吐 zip，还把
  // Content-Type 谎报成 image/png；反过来 .pages 会被转成 PDF。只看扩展名或只看
  // mime 都会走错管道，所以两边都嗅一次。OOXML（docx/xlsx）本身也是 zip，但它的
  // 管道是 LibreOffice，不能被压缩包读取器抢走。
  const bytesArePdf = buffer.subarray(0, 5).toString('latin1') === '%PDF-';
  const bytesAreZip = isArchivePayload(buffer, ext);

  let text;
  let kind;
  // 页数只有 PDF 管道给得出；调用方靠它判「内容在图上」那类文件
  let pageCount = 0;
  if (
    route === 'pdf' ||
    mimeType === 'application/pdf' ||
    bytesArePdf ||
    (route == null && previewsAsPdf(ext))
  ) {
    // Covers native PDFs *and* anything the proxy converted to PDF (iWork,
    // Office, EPUB): the payload is PDF, so report the pipeline that ran.
    const pdf = await extractPdfText(buffer);
    text = pdf.text;
    pageCount = pdf.pageCount;
    kind = 'pdf';
  } else if (route === 'archive' || bytesAreZip) {
    // zip / epub：读包里真正的文本成员（CS50 的 starter+tests、epub 正文）
    let archive;
    try {
      archive = extractZipText(buffer, { label: filename });
    } catch (error) {
      const wrapped = new Error(
        `压缩包解析失败：${String(error.message || '').slice(0, 80)}`,
      );
      wrapped.code = 'zip_unparseable';
      throw wrapped;
    }
    if (archive.included === 0 && archive.manifest.length === 0) {
      // 连清单都给不出（空包）才算读不到
      const empty = new Error(
        `压缩包 ${archive.memberCount} 个成员里没有文本文件`,
      );
      empty.code = 'archive_no_text';
      throw empty;
    }
    text = archive.text;
    kind = 'zip';
  } else if (route === 'html' || hasExtension(ext, HTML_EXTENSIONS)) {
    text = stripHtml(buffer.toString('utf-8'));
    kind = 'html';
  } else if (
    route === 'text' ||
    hasExtension(ext, TEXT_EXTENSIONS) ||
    mimeType.startsWith('text/')
  ) {
    text = buffer.toString('utf-8').trim();
    kind = 'text';
  } else if (route === 'office' || hasExtension(ext, OFFICE_EXTENSIONS)) {
    text = await convertViaLibreOffice(buffer, filename);
    kind = 'office';
  } else if (isImage(ext) || mimeType.startsWith('image/')) {
    return { kind: 'image', text: '', truncated: false };
  } else {
    const error = new Error(
      `暂不支持读取的文件类型：${ext || mimeType || 'unknown'}。` +
        `音视频（mp4/mp3/mov 等）和二进制程序文件无法转成文字或图片，AI 读不了；` +
        `请让用户直接描述内容、换文字/图片材料，或把关键页截图发到对话里。`,
    );
    error.code = 'unsupported';
    throw error;
  }

  if (!text) {
    const error = new Error('No extractable text found in file');
    error.code = 'empty';
    // 空文字层 + 有页数 = 十有八九是扫描件：调用方据此去渲染页面图，
    // 而不是只在面板上留一句「读不到」
    if (kind === 'pdf') error.pageCount = pageCount;
    throw error;
  }

  const { text: truncatedText, truncated } = truncateText(text);
  // pageCount 是 PDF 独有的附加信息，其它管道不给（免得调用方误以为 0 页）
  return kind === 'pdf'
    ? { kind, text: truncatedText, truncated, pageCount }
    : { kind, text: truncatedText, truncated };
}
