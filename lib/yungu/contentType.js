/**
 * Content-type resolution for the Yungu attachment proxy.
 *
 * Kept out of the route file on purpose: App Router only allows a fixed set of
 * exports from a `route.js`, and this logic is worth unit-testing directly.
 */

const EXT_TYPES = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // The Apple iWork trio and every OOXML format are ZIP containers underneath,
  // so the magic bytes alone cannot tell a .pages from a .docx — the extension
  // is the only signal available here.
  pages: 'application/vnd.apple.pages',
  numbers: 'application/vnd.apple.numbers',
  key: 'application/vnd.apple.keynote',
  epub: 'application/epub+zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  py: 'text/x-python; charset=utf-8',
  json: 'application/json',
  csv: 'text/csv; charset=utf-8',
  zip: 'application/zip',
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Lowercased extension of a filename, without the dot. '' when there is none. */
export function extensionOf(name) {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop();
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Filename without its extension, keeping the directory part off. Used when the
 * served bytes are not the format the name claims (e.g. preview_file hands back
 * PDF for a `.pptx`): the response name must follow the bytes.
 */
export function stemOf(name) {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return base;
  return base.slice(0, dot);
}

/**
 * Identifies a body from its first bytes.
 *
 * The OSS host behind `/api/new_download_file` labels every object
 * `multipart/form-data`, so the upstream header is actively wrong on the
 * download path and must not be forwarded. Sniffing is what keeps the *preview*
 * path correct too: a `.docx` served through `preview_file` really is PDF bytes,
 * and the <iframe> needs `application/pdf` to render it — a type derived from the
 * misleading `.docx` name would make the browser try to save it instead.
 *
 * @param {Buffer|Uint8Array} head first bytes of the body
 * @param {string} ext lowercased extension from the known filename
 * @param {string|null} [upstreamType] what the server claimed
 * @returns {string} content-type to serve
 */
export function detectContentType(head, ext, upstreamType = null) {
  const buf = Buffer.isBuffer(head) ? head : Buffer.from(head || []);
  const ascii = buf.subarray(0, 12).toString('latin1');

  if (ascii.startsWith('%PDF-')) return 'application/pdf';
  if (
    buf.subarray(0, 4).toString('latin1') === 'PK\x03\x04' ||
    ascii.startsWith('PK\x05\x06')
  ) {
    return EXT_TYPES[ext] || 'application/zip';
  }
  if (buf.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (ascii.startsWith('GIF8')) return 'image/gif';
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP')
    return 'image/webp';
  // ISO-BMFF: the `ftyp` box sits at offset 4 for essentially every MP4.
  if (ascii.slice(4, 8) === 'ftyp') return 'video/mp4';
  if (ascii.startsWith('ID3') || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0))
    return 'audio/mpeg';
  if (ascii.startsWith('OggS')) return 'audio/ogg';
  if (ascii.startsWith('wOFF') || ascii.startsWith('wOF2')) return 'font/woff';
  if (ascii.startsWith('{\\rtf')) return 'application/rtf';

  // Nothing matched: a text format, or something unrecognised. Fall back to the
  // extension first, and only then to the claimed type — but never to the
  // multipart/form-data lie.
  if (EXT_TYPES[ext]) return EXT_TYPES[ext];
  if (upstreamType && upstreamType !== 'multipart/form-data')
    return upstreamType;
  return 'application/octet-stream';
}

export { EXT_TYPES };
