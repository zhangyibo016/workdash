/**
 * Which attachment types the text-extraction pipeline can read.
 *
 * 用途：MCP 的附件读取工具（`yungu_read_attachment` / `dingtalk_read_attachment`）
 * 和 `/api/hermes/attachments/extract`。**不是**用户上传的处理方式：从
 * 2026-12-13 起，WorkDash 对话/作业页的用户上传不再转文字，而是把原文件
 * 通过 `file.attach` 交给 agent（见 lib/hermes/attachments.js）。
 *
 * 历史上这份白名单还被云谷作业页当作「能不能读」的客户端判断，后来两边
 * 漂移到 31 种格式被误拒，因此收成单一来源。现在只剩读取侧在用。
 */

const TEXT = [
  'txt',
  'md',
  'markdown',
  'log',
  'csv',
  'tsv',
  'json',
  'xml',
  'yaml',
  'yml',
  'js',
  'jsx',
  'ts',
  'tsx',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'sh',
  'sql',
  'css',
];

const HTML = ['html', 'htm'];

const OFFICE = [
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'odt',
  'ods',
  'odp',
  'rtf',
];

const IMAGE = ['png', 'jpg', 'jpeg', 'gif', 'webp'];

/**
 * 容器格式：云谷的 `/api/preview_file` 对它们**不做任何转换**，原样吐回 zip 字节
 * （实测 Content-Type 还谎报 image/png）。以前提取器按扩展名找不到管道就抛
 * unsupported，于是「CS50 starter/tests 压缩包」「epub 电子书」这类作业本体
 * 全部显示读不到。现在由 lib/hermes/zipText.js 读其中的文本成员。
 *
 * `.epub` 同时也在 PDF_RENDERED_EXTENSIONS 里（云谷确实有时把它转成 PDF），
 * 所以到底走压缩包还是走 PDF 由**字节魔数**决定，不是由扩展名决定 —— 见
 * extractContent.js 的 bytesArePdf / bytesAreZip。
 */
const ARCHIVE = ['zip', 'epub', 'cbz'];

// Extracted to text. Images are handled separately: they are attached to the
// gateway as bytes for the model to look at, never extracted.
export const TEXT_EXTENSIONS = new Set(TEXT);
export const HTML_EXTENSIONS = new Set(HTML);
export const OFFICE_EXTENSIONS = new Set(OFFICE);
export const IMAGE_EXTENSIONS = new Set(IMAGE);
export const PDF_EXTENSIONS = new Set(['pdf']);
export const ARCHIVE_EXTENSIONS = new Set(ARCHIVE);

/**
 * Types the Yungu attachment proxy renders to PDF before the bytes leave the
 * server (`/api/preview_file`): the whole Office family plus the Apple iWork
 * trio and EPUB. When we read one of these back, the payload really is a PDF,
 * so the PDF extractor — not LibreOffice — is the right pipeline. iWork files
 * are not in OFFICE_EXTENSIONS (that set is about the text extractor's routes),
 * so list them explicitly.
 */
export const PDF_RENDERED_EXTENSIONS = new Set([
  ...OFFICE,
  'pages',
  'numbers',
  'key',
  'epub',
]);

/**
 * Will the proxy hand this back as PDF bytes? True for native PDFs and every
 * type the server converts. Note this is about the *response*, not whether the
 * extractor has a pipeline: `.pages` has no extract route of its own yet is
 * still perfectly readable once the server converts it.
 */
export function previewsAsPdf(extension) {
  return (
    hasExtension(extension, PDF_EXTENSIONS) ||
    hasExtension(extension, PDF_RENDERED_EXTENSIONS)
  );
}

/** 有没有压缩包管道（决定面板要不要在上传/预览时提示「可读」）。 */
export function isArchive(extension) {
  return hasExtension(extension, ARCHIVE_EXTENSIONS);
}

/** Everything the extract endpoint can turn into text. */
export const EXTRACTABLE_EXTENSIONS = new Set([
  ...TEXT,
  ...HTML,
  ...OFFICE,
  ...PDF_EXTENSIONS,
  ...ARCHIVE,
]);

/**
 * Case-insensitive, dot-optional extension check. `extOf()` already strips the
 * dot, but callers that receive a raw filename should not have to.
 */
export function hasExtension(extension, set) {
  if (!extension) return false;
  return set.has(String(extension).replace(/^\./, '').toLowerCase());
}

export function isExtractable(extension) {
  return hasExtension(extension, EXTRACTABLE_EXTENSIONS);
}

export function isImage(extension) {
  return hasExtension(extension, IMAGE_EXTENSIONS);
}

/** Does the extract route have a text pipeline for this extension? */
export function extractRouteFor(extension) {
  const ext = String(extension || '')
    .replace(/^\./, '')
    .toLowerCase();
  if (PDF_EXTENSIONS.has(ext)) return 'pdf';
  if (HTML_EXTENSIONS.has(ext)) return 'html';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  if (OFFICE_EXTENSIONS.has(ext)) return 'office';
  if (ARCHIVE_EXTENSIONS.has(ext)) return 'archive';
  return null;
}
