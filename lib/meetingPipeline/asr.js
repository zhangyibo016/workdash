import config from '@/lib/config';
import { slotRef } from '@/lib/control/runtimeModels';
import { getTierOverride } from '@/lib/llmTiers';
import { Agent, fetch as undiciFetch, FormData } from 'undici';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Read the control-console 录音转写 slot (models.json) at call time. */
async function workdashAsrSlot() {
  try {
    const { load, workdashResolve } = await import('@/lib/control/models');
    return workdashResolve(load(), 'asr');
  } catch (error) {
    console.warn(
      `[meeting-pipeline][asr] could not read control-console asr slot: ${error?.message || error}`,
    );
    return null;
  }
}

/**
 * Resolve the ASR provider for one call.
 *
 * Order: control-console «录音转写» slot > MEETING_ASR_PROVIDER env > local
 * SenseVoice. An empty slot means the local sidecar, matching the console copy.
 */
export async function resolveAsrProvider() {
  const slot = await workdashAsrSlot();
  if (slot?.baseUrl && slot?.model) {
    if (/^(local-asr\/|local:)/i.test(slot.model)) {
      // Meeting recordings are long. The Magpie gateway aborts a local ASR
      // call after 3 minutes, so a 100-minute meeting can never finish through
      // it. Local SenseVoice always talks to the sidecar directly; only cloud
      // models keep using the gateway/slot URL.
      return {
        provider: 'local',
        baseUrl: String(
          process.env.MEETING_ASR_LOCAL_URL || 'http://local-asr:8000',
        ).replace(/\/$/, ''),
        model: slot.model,
        source: 'workdash:local-direct',
      };
    }
    return {
      provider: 'cloud',
      baseUrl: slot.baseUrl,
      model: slot.model,
      apiKey: slot.apiKey || '',
      source: 'workdash',
    };
  }
  const env = String(process.env.MEETING_ASR_PROVIDER || 'local').toLowerCase();
  if (env === 'local') {
    return {
      provider: 'local',
      baseUrl: String(
        process.env.MEETING_ASR_LOCAL_URL || 'http://local-asr:8000',
      ).replace(/\/$/, ''),
      source: 'env:local',
    };
  }
  return { provider: 'qwen', source: `env:${env}` };
}

/**
 * Build the ASR endpoint from the console variable's base URL verbatim.
 *
 * StepFun serves file transcription over SSE at `{base}/audio/asr/sse`; the
 * Step Plan subscription lives at `https://api.stepfun.com/step_plan/v1`, so
 * rewriting the base (as the old `/v1/audio/transcriptions` helper did) both
 * ignored the configured URL and billed the pay-as-you-go endpoint.
 */
export function asrSseUrl(baseUrl) {
  const raw = String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '');
  if (!raw) return '';
  if (raw.endsWith('/audio/asr/sse')) return raw;
  return `${raw}/audio/asr/sse`;
}

/**
 * ASR tier override (settings page) — null keeps env-driven QWEN_FILETRANS_* values.
 *
 * 优先级：控制台「云端录音文件转写」槽位 > Settings 页的 tier 覆盖（DB）> env。
 * 槽位给出地址 + 模型 + 密钥三件套，所以换变量不会残留旧密钥。
 */
async function asrTierConfig() {
  const slot = slotRef('filetrans');
  if (slot?.baseUrl && slot?.model) {
    return {
      baseUrl: slot.baseUrl.replace(/\/$/, ''),
      model: slot.model,
      apiKey: slot.apiKey || config.qwenAsrApiKey,
      source: 'workdash',
    };
  }
  const t = await getTierOverride('asr');
  if (t) {
    return {
      baseUrl: t.baseUrl.replace(/\/$/, ''),
      model: t.model,
      apiKey: config.qwenAsrApiKey,
      source: 'tier',
    };
  }
  return {
    baseUrl: config.qwenFiletransBaseUrl.replace(/\/$/, ''),
    model: config.qwenFiletransModel,
    apiKey: config.qwenAsrApiKey,
    source: 'env',
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatBytes(bytes) {
  if (!bytes) return 'unknown';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(2)} MB` : `${bytes} bytes`;
}

function logAsr(message, meta = {}) {
  const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
  console.log(`[meeting-pipeline][asr] ${message}${metaStr}`);
}

function requireAsrConfig() {
  // 密钥也可以来自控制台的「云端录音文件转写」槽位（变量的 api_key）。
  if (!config.qwenAsrApiKey && !slotRef('filetrans')?.apiKey) {
    throw new Error('Missing QWEN_ASR_API_KEY for meeting ASR');
  }
}

const ASR_FETCH_ATTEMPTS = 4;
const ASR_RETRY_BASE_MS = 1000;
const ASR_RETRY_MAX_MS = 15000;
const RETRYABLE_FETCH_CODES = new Set([
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * Local SenseVoice transcription can outlast undici's default 300s headers
 * timeout (the sidecar answers only after the full decode finishes), which
 * aborted long meetings with `UND_ERR_HEADERS_TIMEOUT`. Node's global fetch
 * rejects a dispatcher from the npm `undici` package (UND_ERR_INVALID_ARG),
 * so direct ASR calls use undici's own fetch with a dedicated agent instead.
 * The local sidecar is CPU-bound with no reliable upper bound, hence no
 * deadline there; the cloud SSE endpoint gets the configured ASR deadline.
 */
const LOCAL_ASR_DISPATCHER = new Agent({
  headersTimeout: 0,
  bodyTimeout: 0,
  connectTimeout: 15000,
});

const CLOUD_ASR_DISPATCHER = new Agent({
  headersTimeout: config.meetingAsrHttpTimeoutSec * 1000,
  bodyTimeout: config.meetingAsrHttpTimeoutSec * 1000,
  connectTimeout: 20000,
});

function fetchErrorCode(error) {
  return error?.cause?.code || error?.code || error?.name || '';
}

/** True for transient transport/HTTP errors worth retrying (exported for tests). */
export function isRetryableAsrFetchError(error) {
  if (error?.retryableHttp === true) return true;
  const code = fetchErrorCode(error);
  return RETRYABLE_FETCH_CODES.has(code) || code === 'TimeoutError';
}

function retryAfterMs(value) {
  if (!value) return null;
  const seconds = Number.parseFloat(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : null;
}

/** Backoff delay for an attempt, honoring Retry-After (exported for tests). */
export function asrRetryDelayMs(error, attempt) {
  return Math.min(
    retryAfterMs(error?.retryAfter) ?? ASR_RETRY_BASE_MS * 2 ** (attempt - 1),
    ASR_RETRY_MAX_MS,
  );
}

function describeError(error) {
  const cause = error?.cause;
  if (cause?.code) return `${error?.message || error}: ${cause.code}`;
  return error instanceof Error ? error.message : String(error);
}

async function requestJson(url, options) {
  let lastError = null;
  for (let attempt = 1; attempt <= ASR_FETCH_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, options);
      const raw = await response.text();
      let payload = {};
      if (raw) {
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = { raw };
        }
      }
      if (!response.ok) {
        lastError = Object.assign(
          new Error(`ASR HTTP ${response.status}: ${raw.slice(0, 500)}`),
          {
            retryableHttp: RETRYABLE_HTTP_STATUSES.has(response.status),
            retryAfter: response.headers.get('retry-after'),
            status: response.status,
          },
        );
        if (!lastError.retryableHttp || attempt === ASR_FETCH_ATTEMPTS) {
          throw lastError;
        }
      } else {
        return payload;
      }
    } catch (error) {
      if (error === lastError) throw error; // already thrown above
      lastError = error;
      if (!isRetryableAsrFetchError(error) || attempt === ASR_FETCH_ATTEMPTS) {
        throw error;
      }
    }
    const delayMs = asrRetryDelayMs(lastError, attempt);
    logAsr(
      `fetch attempt ${attempt}/${ASR_FETCH_ATTEMPTS} failed; retrying in ${Math.round(delayMs)}ms: ${describeError(lastError)}`,
    );
    await sleep(delayMs);
  }
  throw lastError;
}

export async function submitAsrTask(
  fileUrl,
  { language, audioSize, bitrateKbps } = {},
) {
  requireAsrConfig();
  const tier = await asrTierConfig();

  const body = {
    model: tier.model,
    input: { file_url: fileUrl },
    parameters: {
      enable_itn: false,
      channel_id: [0],
    },
  };
  if (language) body.parameters.language = language;

  const payload = await requestJson(
    `${tier.baseUrl}/services/audio/asr/transcription`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tier.apiKey}`,
        'Content-Type': 'application/json',
        'X-DashScope-Async': 'enable',
      },
      body: JSON.stringify(body),
    },
  );

  const taskId = payload?.output?.task_id;
  if (!taskId) {
    throw new Error(
      `ASR submit response missing task_id: ${JSON.stringify(payload).slice(0, 500)}`,
    );
  }
  logAsr('submitted ASR task', {
    taskId,
    audioSize: formatBytes(audioSize),
    timeoutSec: config.qwenAsrTimeoutForSize(audioSize, { bitrateKbps }),
  });
  return taskId;
}

export async function pollAsrTask(
  taskId,
  { audioSize, bitrateKbps, onPoll, throwIfCancelled } = {},
) {
  requireAsrConfig();

  const timeoutSec = config.qwenAsrTimeoutForSize(audioSize, { bitrateKbps });
  const startedAt = Date.now();
  const { baseUrl, apiKey } = await asrTierConfig();
  let pollCount = 0;
  let firstPollAt = null;
  let lastStatus = null;

  while (Date.now() - startedAt < timeoutSec * 1000) {
    const payload = await requestJson(
      `${baseUrl}/tasks/${encodeURIComponent(taskId)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'X-DashScope-Async': 'enable',
        },
      },
    );

    pollCount += 1;
    if (firstPollAt === null) firstPollAt = Date.now();
    const status = payload?.output?.task_status;
    lastStatus = status;
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    await onPoll?.({ status, pollCount, elapsedSec, timeoutSec });

    if (status === 'SUCCEEDED') {
      logAsr('ASR task succeeded', {
        taskId,
        elapsedSec,
        pollCount,
        queueSec: Math.round((firstPollAt - startedAt) / 1000),
      });
      return { ...payload, elapsedSec, pollCount };
    }
    if (status === 'FAILED') {
      const code = payload?.output?.code || 'UNKNOWN';
      const message = payload?.output?.message || '';
      logAsr('ASR task failed', {
        taskId,
        elapsedSec,
        pollCount,
        code,
        message,
      });
      throw new Error(`ASR task failed: ${code} ${message}`.trim());
    }

    await throwIfCancelled?.();

    await sleep(3000);
  }

  logAsr('ASR task timed out locally', {
    taskId,
    elapsedSec: Math.round((Date.now() - startedAt) / 1000),
    pollCount,
    lastStatus,
    timeoutSec,
  });
  throw new Error(`Timed out waiting for ASR task ${taskId}`);
}

export async function fetchTranscriptPayload(transcriptionUrl) {
  return requestJson(transcriptionUrl, { method: 'GET' });
}

export function transcriptText(payload) {
  const transcripts = payload?.transcripts || [];
  return transcripts
    .map((item) => item?.text?.trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function finalizeAsrResult(taskId, taskPayload) {
  const transcriptionUrl = taskPayload?.output?.result?.transcription_url;
  if (!transcriptionUrl) {
    throw new Error(
      `ASR succeeded without transcription_url: ${JSON.stringify(taskPayload).slice(0, 500)}`,
    );
  }

  return { taskId, taskPayload, transcriptionUrl };
}

async function transcriptFromTask(taskId, taskPayload) {
  const { transcriptionUrl } = finalizeAsrResult(taskId, taskPayload);
  const transcriptPayload = await fetchTranscriptPayload(transcriptionUrl);
  const text = transcriptText(transcriptPayload);
  if (!text) {
    throw new Error('ASR result contained no transcript text');
  }

  return {
    taskId,
    text,
    transcriptionUrl,
    elapsedSec: taskPayload.elapsedSec,
    pollCount: taskPayload.pollCount,
  };
}

/**
 * Resume an already-submitted async ASR task (poll only, no re-submit).
 * Used when a job is retried after a local poll timeout or container restart
 * while the remote task kept running. Throws if the task itself failed.
 */
export async function runAsrFromTask(
  taskId,
  { audioSize, bitrateKbps, onPoll, throwIfCancelled } = {},
) {
  const taskPayload = await pollAsrTask(taskId, {
    audioSize,
    bitrateKbps,
    onPoll,
    throwIfCancelled,
  });
  return transcriptFromTask(taskId, taskPayload);
}

async function openAudio(fileUrl) {
  const response = await fetch(fileUrl);
  if (!response.ok || !response.body) {
    throw new Error(
      `Could not download audio for ASR: HTTP ${response.status} ${response.statusText}`,
    );
  }
  return response;
}

const ASR_EXT_BY_TYPE = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/aac': 'aac',
  'audio/opus': 'opus',
};

/** Container formats accepted by the StepFun SSE transcription API. */
const SSE_AUDIO_FORMATS = new Set(['ogg', 'mp3', 'wav', 'pcm', 'm4a']);

function normalizeAudioFormat(value) {
  const ext = String(value || '')
    .trim()
    .toLowerCase();
  if (ext === 'mpeg' || ext === 'mpga') return 'mp3';
  if (ext === 'wave') return 'wav';
  if (ext === 'x-m4a' || ext === 'mp4') return 'm4a';
  if (ext === 'oga') return 'ogg';
  return ext;
}

/** Pick a StepFun-supported container from the object path or content type. */
function audioFormatFor(fileUrl, contentType) {
  try {
    const ext = new URL(fileUrl).pathname.split('.').pop() || '';
    const format = normalizeAudioFormat(ext);
    if (SSE_AUDIO_FORMATS.has(format)) return format;
  } catch {
    /* fall through to content-type */
  }
  const type = String(contentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const format = normalizeAudioFormat(ASR_EXT_BY_TYPE[type]);
  return SSE_AUDIO_FORMATS.has(format) ? format : null;
}

/** Extension for the temporary input file handed to ffmpeg. */
function audioExtensionFor(fileUrl, contentType) {
  try {
    const ext = normalizeAudioFormat(
      new URL(fileUrl).pathname.split('.').pop(),
    );
    if (/^[a-z0-9]{1,5}$/.test(ext)) return ext;
  } catch {
    /* fall through to content-type */
  }
  const type = String(contentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return normalizeAudioFormat(ASR_EXT_BY_TYPE[type]) || 'bin';
}

/** Transcode an in-memory recording ffmpeg can read into mono 16 kHz MP3. */
async function transcodeToMp3(buffer, sourceFormat) {
  const dir = await mkdtemp(path.join(tmpdir(), 'workdash-asr-'));
  const input = path.join(dir, `audio.${sourceFormat || 'bin'}`);
  const output = path.join(dir, 'audio.mp3');
  try {
    await writeFile(input, buffer);
    await new Promise((resolve, reject) => {
      const ffmpeg = spawn('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        input,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        '32k',
        output,
      ]);
      let stderr = '';
      ffmpeg.stderr.on('data', (chunk) => {
        stderr = `${stderr}${chunk}`.slice(-2000);
      });
      ffmpeg.on('error', reject);
      ffmpeg.on('close', (code) => {
        if (code === 0) resolve();
        else
          reject(
            new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-500)}`),
          );
      });
    });
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Extract the final transcript from the SSE stream emitted by
 * `POST {base}/audio/asr/sse`. Error events are surfaced as failures.
 */
export function transcriptTextFromSse(raw) {
  const events = [];
  let dataLines = [];
  const flush = () => {
    if (!dataLines.length) return;
    const data = dataLines.join('\n').trim();
    dataLines = [];
    if (!data || data === '[DONE]') return;
    try {
      events.push(JSON.parse(data));
    } catch {
      /* ignore non-JSON keepalives */
    }
  };
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (line === '') {
      flush();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
  }
  flush();

  let deltas = '';
  let done = '';
  for (const event of events) {
    if (event?.type === 'error') {
      throw new Error(`ASR stream error: ${event.message || 'unknown error'}`);
    }
    if (event?.type === 'transcript.text.done' && event.text) {
      done = String(event.text);
    } else if (
      event?.type === 'transcript.text.delta' &&
      typeof event.delta === 'string'
    ) {
      deltas += event.delta;
    }
  }
  return (done || deltas).trim();
}

/** Some gateways still answer with JSON despite the SSE Accept header. */
function transcriptTextFromJson(raw) {
  try {
    const payload = JSON.parse(raw);
    return String(
      payload?.text ||
        payload?.audio?.transcription?.text ||
        payload?.transcription?.text ||
        '',
    ).trim();
  } catch {
    return '';
  }
}

/** Local SenseVoice sidecar: POST the raw audio bytes, get { text }. */
async function runLocalAsr(
  fileUrl,
  provider,
  { audioSize, onPoll, throwIfCancelled, segments = false } = {},
) {
  const startedAt = Date.now();
  await throwIfCancelled?.();
  const download = await openAudio(fileUrl);
  await throwIfCancelled?.();

  const query = segments ? '?segments=1' : '';
  const response = await undiciFetch(`${provider.baseUrl}/asr${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: Readable.fromWeb(download.body),
    duplex: 'half',
    dispatcher: LOCAL_ASR_DISPATCHER,
  });
  const raw = await response.text();
  if (!response.ok) {
    throw Object.assign(
      new Error(`Local ASR HTTP ${response.status}: ${raw.slice(0, 500)}`),
      {
        retryableHttp: RETRYABLE_HTTP_STATUSES.has(response.status),
        status: response.status,
      },
    );
  }
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = { text: raw };
  }
  const text = String(payload.text || '').trim();
  if (!text) throw new Error('Local ASR returned no transcript text');

  const elapsedSec =
    Number(payload.elapsed_sec) || Math.round((Date.now() - startedAt) / 1000);
  logAsr('local transcription complete', {
    audioSize: formatBytes(audioSize),
    elapsedSec,
  });
  onPoll?.({ status: 'completed', elapsedSec, timeoutSec: elapsedSec });
  return {
    taskId: null,
    text,
    transcriptionUrl: null,
    elapsedSec,
    pollCount: 1,
    // VAD-cut turns with timestamps; used to attach diarized speaker labels.
    segments: Array.isArray(payload.segments) ? payload.segments : null,
  };
}

/** Local SenseVoice through Magpie's OpenAI transcription endpoint. */
async function runMagpieLocalAsr(
  fileUrl,
  provider,
  { audioSize, onPoll, throwIfCancelled } = {},
) {
  const startedAt = Date.now();
  await throwIfCancelled?.();
  const download = await openAudio(fileUrl);
  await throwIfCancelled?.();

  const contentType =
    download.headers.get('content-type') || 'application/octet-stream';
  const buffer = Buffer.from(await download.arrayBuffer());
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: contentType }), 'audio');
  form.append('model', provider.model);

  const headers = {};
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  const base = String(provider.baseUrl || '').replace(/\/$/, '');
  const response = await undiciFetch(`${base}/audio/transcriptions`, {
    method: 'POST',
    headers,
    body: form,
    dispatcher: LOCAL_ASR_DISPATCHER,
  });
  const raw = await response.text();
  if (!response.ok) {
    throw Object.assign(
      new Error(
        `Magpie local ASR HTTP ${response.status}: ${raw.slice(0, 500)}`,
      ),
      {
        retryableHttp: RETRYABLE_HTTP_STATUSES.has(response.status),
        status: response.status,
      },
    );
  }
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = { text: raw };
  }
  const text = String(payload.text || '').trim();
  if (!text) throw new Error('Magpie local ASR returned no transcript text');

  const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
  logAsr('local transcription complete (magpie)', {
    model: provider.model,
    audioSize: formatBytes(audioSize),
    elapsedSec,
  });
  onPoll?.({ status: 'completed', elapsedSec, timeoutSec: elapsedSec });
  return {
    taskId: null,
    text,
    transcriptionUrl: null,
    elapsedSec,
    pollCount: 1,
  };
}

/**
 * Cloud transcription through the console ASR variable.
 *
 * The configured base URL is used verbatim (`{base}/audio/asr/sse`), so a
 * Step Plan subscription URL stays on the subscription endpoint instead of
 * silently switching to the pay-as-you-go `/v1` API.
 */
async function runCloudAsr(
  fileUrl,
  provider,
  { audioSize, onPoll, throwIfCancelled } = {},
) {
  const startedAt = Date.now();
  await throwIfCancelled?.();
  const download = await openAudio(fileUrl);
  await throwIfCancelled?.();

  const contentType =
    download.headers.get('content-type') || 'application/octet-stream';
  let buffer = Buffer.from(await download.arrayBuffer());
  let format = audioFormatFor(fileUrl, contentType);
  await throwIfCancelled?.();
  if (!format) {
    // The SSE API only accepts ogg/mp3/wav/pcm/m4a. Browser webm/flac/aac
    // recordings (and small files below the transcode threshold) are converted
    // locally before upload.
    buffer = await transcodeToMp3(
      buffer,
      audioExtensionFor(fileUrl, contentType),
    );
    format = 'mp3';
  }

  const url = asrSseUrl(provider.baseUrl);
  const body = JSON.stringify({
    audio: {
      data: buffer.toString('base64'),
      input: {
        transcription: {
          model: provider.model,
          enable_itn: false,
        },
        format: { type: format },
      },
    },
  });
  const response = await undiciFetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${provider.apiKey}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body,
    dispatcher: CLOUD_ASR_DISPATCHER,
  });
  const raw = await response.text();
  if (!response.ok) {
    throw Object.assign(
      new Error(`ASR HTTP ${response.status}: ${raw.slice(0, 500)}`),
      {
        retryableHttp: RETRYABLE_HTTP_STATUSES.has(response.status),
        status: response.status,
        retryAfter: response.headers.get('retry-after'),
      },
    );
  }
  const text = transcriptTextFromSse(raw) || transcriptTextFromJson(raw);
  if (!text) {
    throw new Error(
      `ASR response contained no transcript text: ${raw.slice(0, 500)}`,
    );
  }

  const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
  logAsr('cloud transcription complete', {
    model: provider.model,
    baseUrl: provider.baseUrl,
    audioSize: formatBytes(audioSize),
    elapsedSec,
  });
  onPoll?.({ status: 'completed', elapsedSec, timeoutSec: elapsedSec });
  return {
    taskId: null,
    text,
    transcriptionUrl: null,
    elapsedSec,
    pollCount: 1,
  };
}

export async function runAsr(
  fileUrl,
  {
    language,
    audioSize,
    bitrateKbps,
    onTaskId,
    onPoll,
    throwIfCancelled,
    segments = false,
  } = {},
) {
  const provider = await resolveAsrProvider();
  if (provider.provider === 'local') {
    return runLocalAsr(fileUrl, provider, {
      audioSize,
      onPoll,
      throwIfCancelled,
      segments,
    });
  }
  if (provider.provider === 'local-magpie') {
    return runMagpieLocalAsr(fileUrl, provider, {
      audioSize,
      onPoll,
      throwIfCancelled,
    });
  }
  if (provider.provider === 'cloud') {
    return runCloudAsr(fileUrl, provider, {
      audioSize,
      onPoll,
      throwIfCancelled,
    });
  }

  const taskId = await submitAsrTask(fileUrl, {
    language,
    audioSize,
    bitrateKbps,
  });
  await onTaskId?.(taskId);

  const taskPayload = await pollAsrTask(taskId, {
    audioSize,
    bitrateKbps,
    onPoll,
    throwIfCancelled,
  });
  return transcriptFromTask(taskId, taskPayload);
}
