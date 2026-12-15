/**
 * recording-share（课堂录音共享平台）服务端客户端。
 *
 * 只允许在服务端调用：token 从环境变量读取，绝不下发到浏览器。
 * 学生机/本机都要能访问校内网，基址默认指向校内地址。
 *
 * 接口约定见 recording-share 文档：除 /health 外都要 Bearer token；
 * 错误体统一为 { "detail": "..." }，状态码 401/403/404/409/413/422。
 */
import fs from 'node:fs';

const BASE = (
  process.env.RECORDING_SHARE_BASE_URL ||
  'https://hsapp.yungu.org/recordings/api'
).replace(/\/+$/, '');
const TOKEN = process.env.RECORDING_SHARE_TOKEN || '';

export function recordingShareConfig() {
  return {
    baseUrl: BASE,
    configured: Boolean(TOKEN),
  };
}

function detailOf(data, status) {
  if (data && typeof data.detail === 'string') return data.detail;
  if (data?.detail) return JSON.stringify(data.detail);
  return `HTTP ${status}`;
}

function makeError(status, detail) {
  const error = new Error(`recording-share: ${detail}`);
  error.status = status;
  error.detail = detail;
  return error;
}

export async function rsFetch(
  path,
  { timeout = 10000, method = 'GET', body, headers = {} } = {},
) {
  if (!TOKEN) {
    throw new Error('RECORDING_SHARE_TOKEN 未配置');
  }
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/json',
      ...headers,
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(timeout),
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const res = await fetch(`${BASE}${path}`, init);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw makeError(res.status, detailOf(data, res.status));
  }
  return data;
}

/**
 * Submit a plain-text transcript for a task.
 * Text is capped by the platform at 200,000 chars.
 */
export async function rsSubmitTranscript(taskId, text, { timeout = 30000 } = {}) {
  return rsFetch(`/tasks/${taskId}/transcript`, {
    method: 'POST',
    body: { text },
    timeout,
  });
}

const EXT_MIME = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

/**
 * Upload a recording file for a task. The platform stores it, runs its own
 * ASR, and returns the same shape as the text-submit endpoint. The request
 * only resolves once transcription finishes, so the timeout must be generous.
 */
export async function rsUploadRecording(
  taskId,
  { filePath, filename, ext, timeout = 15 * 60 * 1000 } = {},
) {
  if (!TOKEN) {
    throw new Error('RECORDING_SHARE_TOKEN 未配置');
  }
  const extension = String(ext || filename?.split('.').pop() || 'mp3')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const blob = await fs.openAsBlob(filePath, {
    type: EXT_MIME[extension] || 'application/octet-stream',
  });
  const form = new FormData();
  form.append('file', blob, filename || `recording.${extension}`);

  const res = await fetch(`${BASE}/tasks/${taskId}/recording`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' },
    body: form,
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw makeError(res.status, detailOf(data, res.status));
  }
  return data;
}