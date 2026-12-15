/**
 * lib/fetch/sources/web.js — capture a web page into a Markdown note.
 *
 * Fetching happens server-side (the browser cannot read cross-origin bodies),
 * so the URL is validated against lib/fetch/url-guard.js first and the read is
 * capped by the capture settings' byte limit (lib/fetch/settings.js) so a
 * huge/streaming response cannot exhaust memory.
 */

import { CaptureError } from '../errors.js';
import { captureLimits } from '../settings.js';
import { assertAllowedUrl } from '../url-guard.js';
import { extractHtmlTitle, htmlToMarkdown } from '../html-to-markdown.js';

export const meta = {
  id: 'web',
  label: '网页',
  hint: '粘贴文章 URL，正文会转成 Markdown 存进 inbox/web/',
  dir: 'inbox/web',
  fields: [
    {
      name: 'url',
      label: '网址',
      type: 'url',
      placeholder: 'https://example.com/article',
      required: true,
    },
  ],
};

const TEXTUAL =
  /^(text\/html|application\/xhtml\+xml|text\/plain|text\/markdown)/i;

/**
 * Read a response body into a Buffer, stopping at `maxBytes`.
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<{buffer: Buffer, truncated: boolean}>}
 */
async function readCapped(response, maxBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      buffer: buffer.subarray(0, maxBytes),
      truncated: buffer.length > maxBytes,
    };
  }

  const chunks = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  return {
    buffer: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))),
    truncated,
  };
}

/** Decode bytes using the charset advertised by the response, falling back to UTF-8. */
function decodeBody(buffer, contentType) {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType || '')?.[1];
  if (charset && charset.toLowerCase() !== 'utf-8') {
    try {
      return new TextDecoder(charset).decode(buffer);
    } catch {
      // Unknown label — fall through to UTF-8.
    }
  }
  return buffer.toString('utf-8');
}

/**
 * Capture a URL.
 * @param {{url?: string}} params
 * @returns {Promise<{title: string, dir: string, source: string, frontmatter: object, body: string}>}
 */
export async function capture({ url } = {}) {
  const target = assertAllowedUrl(url);
  const limits = await captureLimits();

  let response;
  try {
    response = await fetch(target, {
      redirect: 'follow',
      headers: {
        'user-agent': limits.fetchUserAgent,
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
      },
      signal: AbortSignal.timeout(limits.fetchTimeoutMs),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new CaptureError('抓取超时，页面没在限定时间内返回', {
        status: 504,
      });
    }
    throw new CaptureError(`无法访问该网址：${error?.message || error}`, {
      status: 502,
    });
  }

  if (!response.ok) {
    throw new CaptureError(`目标站点返回 ${response.status}`, { status: 502 });
  }

  const contentType = response.headers.get('content-type') || '';
  if (contentType && !TEXTUAL.test(contentType)) {
    throw new CaptureError(`暂不支持该内容类型：${contentType.split(';')[0]}`, {
      status: 415,
    });
  }

  const { buffer, truncated } = await readCapped(
    response,
    limits.fetchMaxBytes,
  );
  const html = decodeBody(buffer, contentType);

  const title =
    extractHtmlTitle(html) ||
    target.hostname + target.pathname.replace(/\/$/, '');

  const markdown = htmlToMarkdown(html, {
    baseUrl: response.url || target.toString(),
  });
  if (!markdown) {
    throw new CaptureError('页面里没有提取到可读正文', { status: 502 });
  }

  const capturedAt = new Date().toISOString();
  const quoted = `> 来源：<${target.toString()}>${truncated ? '（内容过长，已截断）' : ''}`;
  const body = `# ${title}\n\n${quoted}\n\n${markdown}\n`;

  return {
    title,
    dir: meta.dir,
    source: meta.id,
    frontmatter: {
      type: 'source',
      title,
      Source: 'web',
      Url: target.toString(),
      Site: target.hostname,
      Captured: capturedAt,
      tags: ['inbox', 'web'],
    },
    body,
  };
}
