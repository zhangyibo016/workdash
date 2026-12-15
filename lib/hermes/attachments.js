/**
 * Attachment preparation for Hermes chat.
 *
 * 图片走网关的图像通道：小图 `image.attach_bytes`（base64 放进一个 WS
 * JSON-RPC 帧），大图先 HTTP 上传到 dashboard `/api/chat/image-upload`
 * （上限 25 MB），网关只收一个 `image.attach {path}` 小帧。
 *
 * 其它文件一律**不转文字**：字节先传到 `/api/chat/file-upload`，再用
 * `file.attach` 把真实文件放进 Hermes 会话工作区，prompt 里只留一条
 * `@file:` 引用。读不读、怎么读由 agent 自己决定（例如按需调用
 * document-to-text skill），WorkDash 不再替它抽取正文。
 *
 * 历史：文档曾由 `/api/hermes/attachments/extract` 抽成纯文本内联进
 * prompt；2026-12 起所有上传都按原文件交给 agent，避免转换丢版式、
 * 丢图片，以及中文被写成 `?` 这类编码问题。
 */

import { fetchHermesBootstrap, hermesFetch } from './api';

/**
 * Images above this size bypass the WebSocket base64 frame
 * (`image.attach_bytes`) and upload over HTTP instead. 1 MB of file is
 * already a ~1.4 MB WS text frame; the meeting pipeline showed raw HTTP
 * streaming scales where a single socket frame does not.
 */
export const IMAGE_WS_ATTACH_MAX_BYTES = 1024 * 1024;

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

function isImageFile(file) {
  return String(file.type || '').startsWith('image/');
}

/**
 * Two attachment lanes:
 * - image → gateway vision channel
 * - anything else (documents, video/audio, unknown binary) → `file.attach`,
 *   staged into the Hermes session workspace so the agent operates on the
 *   real file instead of a text approximation
 */
export function splitAttachments(attachments = []) {
  const images = [];
  const files = [];
  for (const file of attachments) {
    if (isImageFile(file)) images.push(file);
    else files.push(file);
  }
  return { images, files };
}

/**
 * Upload an image to the dashboard's HTTP endpoint (the same one the embedded
 * /chat page uses) and return the gateway-visible path it was saved under.
 * @param {File} file
 * @returns {Promise<string>} absolute path under the Hermes home
 */
async function uploadImageToDashboard(file) {
  const content_base64 = await fileToBase64(file);
  const payload = await hermesFetch('/api/chat/image-upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      data_url: `data:${file.type || 'image/png'};base64,${content_base64}`,
      filename: file.name || 'image.png',
    }),
  });
  const path = String(payload?.path || '').trim();
  if (!path) {
    throw new Error('image upload returned no path');
  }
  return path;
}

/**
 * Stage a file under the active Hermes profile's uploads dir. `file.attach`
 * then copies those bytes into the session workspace, which is what lets the
 * agent hand them to an editing pipeline or a document reader.
 * @param {File} file
 * @returns {Promise<{ path?: string, staged_upload?: object }>}
 */
export async function stageChatFile(file, onProgress) {
  const form = new FormData();
  form.append('file', file, file.name || 'attachment');

  let payload;
  if (typeof XMLHttpRequest === 'undefined') {
    /* Node tests / non-browser callers have no upload progress events. */
    payload = await hermesFetch('/api/chat/file-upload', {
      method: 'POST',
      body: form,
    });
  } else {
    const auth = await fetchHermesBootstrap();
    const base = String(auth.basePath || '').replace(/\/+$/, '');
    payload = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${base}/api/chat/file-upload`);
      xhr.setRequestHeader('Accept', 'application/json');
      if (auth.token) {
        xhr.setRequestHeader('X-Hermes-Session-Token', auth.token);
      }
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        onProgress?.({
          filename: file.name || 'attachment',
          phase: 'upload',
          loaded: event.loaded,
          total: event.total,
        });
      };
      xhr.onload = () => {
        let data = null;
        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          /* HTML error page from a proxy */
        }
        if (xhr.status >= 200 && xhr.status < 300 && data) {
          resolve(data);
        } else {
          reject(
            new Error(
              data?.detail ||
                data?.error ||
                `Upload failed (${xhr.status})`,
            ),
          );
        }
      };
      xhr.onerror = () =>
        reject(new Error('网络请求失败：Hermes 网关暂时不可达'));
      xhr.send(form);
    });
  }

  if (!payload || (!payload.path && !payload.staged_upload)) {
    throw new Error('file upload returned no path');
  }
  onProgress?.({
    filename: file.name || 'attachment',
    phase: 'attach',
    loaded: typeof file.size === 'number' ? file.size : 0,
    total: typeof file.size === 'number' ? file.size : 0,
  });
  return payload;
}

/**
 * Attach images via `attachImage`/`attachImagePath` and stage every other
 * file through `attachFile`. No text extraction: the agent receives the real
 * file and decides how to read it.
 *
 * Per-file failures are collected instead of thrown so one bad attachment
 * does not abort the others; the caller decides whether the accumulated
 * errors should abort the whole send.
 *
 * @param {File[]} files
 * @param {{ attachImage?: (image: { content_base64: string, filename: string }) => Promise<void>,
 *           attachImagePath?: (path: string, filename: string) => Promise<void>,
 *           attachFile?: (file: { name: string, path?: string, staged_upload?: object }) => Promise<{ ref_text?: string }>,
 *           onProgress?: (progress: { filename: string, loaded: number, total: number }) => void,
 *           stagedUploads?: WeakMap<File, Promise<{ path?: string, staged_upload?: object }>> }} options
 * @returns {Promise<{ attachmentBlocks: string[], attachmentErrors: string[] }>}
 */
export async function prepareAttachments(
  files,
  { attachImage, attachImagePath, attachFile, onProgress, stagedUploads } = {},
) {
  const { images, files: rawFiles } = splitAttachments(files);
  const attachmentBlocks = [];
  const attachmentErrors = [];

  for (const file of images) {
    const filename = file.name || 'image.png';
    try {
      if (typeof file.size === 'number' && file.size > IMAGE_WS_ATTACH_MAX_BYTES) {
        if (!attachImagePath) {
          throw new Error('large image upload unavailable');
        }
        // Meeting-style fix: big bytes over HTTP, tiny control frame over WS.
        const path = await uploadImageToDashboard(file);
        await attachImagePath(path, filename);
      } else {
        const content_base64 = await fileToBase64(file);
        await attachImage?.({ content_base64, filename });
      }
    } catch (error) {
      attachmentErrors.push(
        `${filename}: ${error?.message || String(error)}`,
      );
    }
  }

  for (const file of rawFiles) {
    const filename = file.name || 'attachment';
    try {
      if (!attachFile) {
        throw new Error('file attachment unavailable');
      }
      /* A file dropped earlier may already be staged (or still uploading).
         Reuse that transfer instead of sending the same bytes twice. */
      let upload = stagedUploads?.get ? stagedUploads.get(file) : null;
      if (upload && typeof upload.then === 'function') upload = await upload;
      if (!upload) upload = await stageChatFile(file, onProgress);
      const result = await attachFile({
        name: filename,
        path: upload.path,
        staged_upload: upload.staged_upload,
      });
      const ref = String(result?.ref_text || '').trim();
      if (!ref) throw new Error('file attach returned no reference');
      attachmentBlocks.push(
        `\n\n[Attached file: ${filename}]\n${ref}`,
      );
    } catch (error) {
      attachmentErrors.push(
        `${filename}: ${error?.message || String(error)}`,
      );
    }
  }

  return { attachmentBlocks, attachmentErrors };
}
