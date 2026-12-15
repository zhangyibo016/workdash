'use client';

/**
 * Module-level recording engine for the class recorder.
 *
 * Why this is not component state: Next.js client-side navigation unmounts the
 * page component but keeps the document (and this module) alive. Holding the
 * MediaRecorder, stream, chunks and timers here means leaving `/meetings` no
 * longer stops a recording — it keeps running, and the global
 * `RecordingIndicator` shows live state on every page.
 *
 * Audio chunks are also spooled to IndexedDB every few seconds. A full reload
 * (deployment asset mismatch, Chrome memory saver discarding a background tab,
 * manual refresh) therefore no longer loses the take: on the next load the
 * chunks are rebuilt into a preview and can be uploaded, or the user can append
 * another segment.
 */

import {
  buildRecordingBlob,
  extensionForMime,
  pickRecorderMimeType,
} from '@/lib/hermes/voiceRecording';
import { recordingFilename } from '@/lib/meetings/recording';
import { startUpload } from './uploadStore';

// Hard stop before an all-day recording can exhaust browser memory.
export const MAX_RECORDING_MS = 4 * 60 * 60 * 1000;
const TICK_MS = 250;
const LEVEL_THROTTLE_MS = 120;

// Local spool. Kept short-lived: anything not uploaded is dropped after a day.
const DB_NAME = 'workdash-recording';
const DB_VERSION = 1;
const RESTORE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// S3 multipart requires >= 5 MiB for every part except the last.
const STREAM_PART_BYTES = 5 * 1024 * 1024;
// The parts route caps a single request at 8 MiB. Buffers can briefly grow past
// the 5 MiB flush threshold while an upload is in flight, so a part may span
// 5-8 MiB. Never split on the 5 MiB boundary itself: a small trailing slice
// would become a non-final S3 part below the 5 MiB minimum and fail completion.
const STREAM_MAX_PART_BYTES = 8 * 1024 * 1024;

const IDLE = Object.freeze({
  phase: 'idle',
  elapsedMs: 0,
  level: 0,
  startedAt: null,
  recorded: null,
  subject: '',
  hint: null,
  participantsText: '',
  attendees: [],
  attendeesConfirmed: false,
  topicHint: '',
  calendarEvent: null,
  error: '',
  notice: '',
  canPause: false,
  uploadedBytes: 0,
  uploadError: '',
});

let state = IDLE;
const listeners = new Set();

let recorder = null;
let stream = null;
let chunks = [];
let mimeType = '';
let startedAt = null;
let segmentStart = null;
let accumulatedMs = 0;
let tickTimer = null;
let meterSource = null;
let analyser = null;
let meterRaf = null;
let audioCtx = null;
let lastLevelAt = 0;
let objectUrls = [];
let subjectTouched = false;
let starting = false;
let session = 0;
let finalized = false;
let processingWatchdog = null;
let stopReason = null;
let wakeLock = null;
let guardsInstalled = false;
let priorTakes = [];

// IndexedDB spool state.
let dbPromise = null;
let batchId = null;
let currentTakeId = null;
let writeChain = Promise.resolve();
let restoreStarted = false;

// Live streaming upload (5 MiB parts while recording).
let streamSession = null;
let streamError = '';
let currentPart = null;
let retryPart = null;
let partChain = Promise.resolve();
let uploadedBytes = 0;
let heartbeatTimer = null;

function emit(patch) {
  state = { ...state, ...patch };
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A broken subscriber must not stop the recording.
    }
  }
}

export function subscribeRecording(listener) {
  listeners.add(listener);
  if (!restoreStarted && typeof window !== 'undefined') {
    restoreStarted = true;
    restoreRecording().catch(() => {});
  }
  return () => listeners.delete(listener);
}

export function getRecordingState() {
  return state;
}

export function getServerRecordingState() {
  return IDLE;
}

export function isRecordingActive() {
  return state.phase === 'recording' || state.phase === 'paused';
}

function isMediaSupported() {
  return Boolean(
    typeof navigator !== 'undefined' &&
    navigator.mediaDevices?.getUserMedia &&
    typeof window !== 'undefined' &&
    typeof window.MediaRecorder !== 'undefined',
  );
}

function nowMs() {
  return new Date().getTime();
}

function currentElapsed() {
  return accumulatedMs + (segmentStart ? nowMs() - segmentStart : 0);
}

function aggregateTakes(takes) {
  return {
    takes,
    durationMs: takes.reduce((sum, take) => sum + (take.durationMs || 0), 0),
    size: takes.reduce((sum, take) => sum + (take.size || 0), 0),
    startedAt: takes[0]?.startedAt || new Date(),
  };
}

function revokeObjectUrls() {
  objectUrls.forEach((url) => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Already revoked.
    }
  });
  objectUrls = [];
}

/* ------------------------------------------------------------------ */
/* IndexedDB spool                                                     */
/* ------------------------------------------------------------------ */

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('takes')) {
        const takes = db.createObjectStore('takes', {
          keyPath: 'id',
          autoIncrement: true,
        });
        takes.createIndex('batchId', 'batchId', { unique: false });
      }
      if (!db.objectStoreNames.contains('chunks')) {
        const chunksStore = db.createObjectStore('chunks', {
          keyPath: 'id',
          autoIncrement: true,
        });
        chunksStore.createIndex('takeId', 'takeId', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

async function idbGet(db, store, key) {
  const tx = db.transaction(store);
  return idbRequest(tx.objectStore(store).get(key));
}

async function idbPut(db, store, value) {
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).put(value);
  await transactionDone(tx);
}

async function idbAdd(db, store, value) {
  const tx = db.transaction(store, 'readwrite');
  const request = tx.objectStore(store).add(value);
  const key = await idbRequest(request);
  await transactionDone(tx);
  return key;
}

async function getBatchTakes(db, batch) {
  const tx = db.transaction('takes');
  const index = tx.objectStore('takes').index('batchId');
  const rows = await idbRequest(index.getAll(batch));
  return rows.sort((a, b) => (a.index || 0) - (b.index || 0));
}

async function getTakeChunkKeys(db, takeId) {
  const tx = db.transaction('chunks');
  const index = tx.objectStore('chunks').index('takeId');
  return idbRequest(index.getAllKeys(takeId));
}

async function getTakeChunks(db, takeId) {
  const tx = db.transaction('chunks');
  const index = tx.objectStore('chunks').index('takeId');
  const rows = await idbRequest(index.getAll(takeId));
  return rows.sort((a, b) => a.id - b.id).map((row) => row.data);
}

async function clearBatch(db, batch) {
  if (!batch) return;
  const takes = await getBatchTakes(db, batch);
  for (const take of takes) {
    const keys = await getTakeChunkKeys(db, take.id);
    const chunkTx = db.transaction('chunks', 'readwrite');
    keys.forEach((key) => chunkTx.objectStore('chunks').delete(key));
    await transactionDone(chunkTx);
  }
  const takeTx = db.transaction('takes', 'readwrite');
  takes.forEach((take) => takeTx.objectStore('takes').delete(take.id));
  await transactionDone(takeTx);
  const meta = await idbGet(db, 'meta', 'batch');
  if (meta?.value === batch) {
    const metaTx = db.transaction('meta', 'readwrite');
    metaTx.objectStore('meta').delete('batch');
    await transactionDone(metaTx);
  }
}

function persistChunk(data) {
  const takeId = currentTakeId;
  if (!takeId || !data?.size) return Promise.resolve(null);
  const task = writeChain.then(async () => {
    const db = await openDb();
    if (!db) return null;
    return idbAdd(db, 'chunks', { takeId, data });
  });
  writeChain = task.catch(() => {});
  return task.catch(() => null);
}

async function deleteChunkKeys(keys) {
  if (!keys?.length) return;
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction('chunks', 'readwrite');
    keys.forEach((key) => tx.objectStore('chunks').delete(key));
    await transactionDone(tx);
  } catch {
    // Losing a cleanup is harmless; the 24h restore window handles strays.
  }
}

async function saveMeta(key, record) {
  const db = await openDb();
  if (!db) return;
  try {
    await idbPut(db, 'meta', { key, value: record });
  } catch {
    // Best-effort spool metadata.
  }
}

async function deleteMeta(key) {
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').delete(key);
    await transactionDone(tx);
  } catch {
    // Best-effort.
  }
}

function updateTake(partial) {
  const takeId = currentTakeId;
  if (!takeId) return;
  writeChain = writeChain
    .then(async () => {
      const db = await openDb();
      if (!db) return;
      const row = await idbGet(db, 'takes', takeId);
      if (!row) return;
      await idbPut(db, 'takes', { ...row, ...partial });
    })
    .catch(() => {});
}

async function beginBatch() {
  const db = await openDb();
  if (!db) return null;
  const meta = await idbGet(db, 'meta', 'batch');
  if (meta?.value) await clearBatch(db, meta.value);
  const next =
    globalThis.crypto?.randomUUID?.() || `b-${Date.now()}-${Math.random()}`;
  await idbPut(db, 'meta', {
    key: 'batch',
    value: next,
    createdAt: Date.now(),
  });
  batchId = next;
  return next;
}

async function beginTake(index, at, mime) {
  const db = await openDb();
  if (!db || !batchId) return null;
  try {
    const id = await idbAdd(db, 'takes', {
      batchId,
      index,
      startedAt: at.toISOString(),
      mimeType: mime,
      elapsedMs: 0,
      done: false,
    });
    currentTakeId = id;
    return id;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Live upload while recording (5 MiB multipart parts)                 */
/* ------------------------------------------------------------------ */

function startStreamHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(
    () => {
      const session = streamSession;
      if (!session) return;
      fetch(`/api/meetings/uploads/${session.uploadId}/heartbeat`, {
        method: 'POST',
      }).catch(() => {});
    },
    10 * 60 * 1000,
  );
}

function stopStreamHeartbeat() {
  if (!heartbeatTimer) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

async function initStreamingSession(name, type, at) {
  try {
    const response = await fetch('/api/meetings/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        submissionId:
          globalThis.crypto?.randomUUID?.() ||
          `stream-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        streaming: true,
        audioFiles: [{ name, type, size: 0 }],
        supplementaryFiles: [],
        recordedAt: at.toISOString(),
      }),
      signal:
        typeof AbortSignal !== 'undefined' && AbortSignal.timeout
          ? AbortSignal.timeout(8000)
          : undefined,
    });
    if (!response.ok) return null;
    const data = await response.json();
    const upload = (data.uploads || []).find((item) => item.kind === 'audio');
    if (!upload?.id) return null;
    const session = {
      jobId: data.jobId,
      uploadId: upload.id,
      nextPartNumber: 1,
      startedAt: at.toISOString(),
      mimeType: type,
      name,
      elapsedMs: 0,
      batchId,
      takeId: currentTakeId,
    };
    await saveMeta('stream', session);
    startStreamHeartbeat();
    return session;
  } catch {
    return null;
  }
}

async function uploadPartWithRetry(uploadId, partNumber, blob) {
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let response = null;
    try {
      response = await fetch(
        `/api/meetings/uploads/${uploadId}/parts/${partNumber}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: blob,
        },
      );
    } catch (error) {
      lastError = error;
    }

    if (response?.ok) return;

    if (response) {
      const detail = await response.text().catch(() => '');
      const error = new Error(
        `分片 ${partNumber} 上传失败 (${response.status})${detail ? `: ${detail}` : ''}`,
      );
      // Permanent client errors (except timeout/rate limit) should not retry.
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429
      ) {
        throw error;
      }
      lastError = error;
    }

    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(1000 * 2 ** attempt, 15000)),
    );
  }
  throw lastError || new Error(`分片 ${partNumber} 上传失败`);
}

function ensurePart() {
  if (!currentPart) currentPart = { blobs: [], size: 0, writes: [] };
  return currentPart;
}

function sumBlobSizes(blobs) {
  return blobs.reduce((total, blob) => total + blob.size, 0);
}

/** Take whole leading chunks up to maxBytes, leaving the rest in order. */
function takeLeadingBatch(part, maxBytes) {
  const take = { blobs: [], size: 0, writes: [] };
  let index = 0;
  while (
    index < part.blobs.length &&
    take.size + part.blobs[index].size <= maxBytes
  ) {
    take.blobs.push(part.blobs[index]);
    take.writes.push(part.writes[index]);
    take.size += part.blobs[index].size;
    index += 1;
  }
  // A single chunk larger than the cap is uploaded as-is so it is not stuck.
  if (!take.blobs.length && part.blobs.length) {
    take.blobs.push(part.blobs[0]);
    take.writes.push(part.writes[0]);
    take.size = part.blobs[0].size;
    index = 1;
  }
  const restBlobs = part.blobs.slice(index);
  return {
    take,
    rest: {
      blobs: restBlobs,
      size: sumBlobSizes(restBlobs),
      writes: part.writes.slice(index),
    },
  };
}

function mergeParts(first, second) {
  if (!second || !second.blobs.length) return first;
  if (!first || !first.blobs.length) return second;
  return {
    blobs: [...first.blobs, ...second.blobs],
    size: first.size + second.size,
    writes: [...first.writes, ...second.writes],
  };
}

/**
 * Upload buffered audio. Non-final flushes stay at 5-8 MiB per part and keep
 * any sub-5 MiB remainder buffered (a non-final S3 part cannot be smaller than
 * 5 MiB). The final flush may use several parts; only its last part may be
 * small.
 *
 * Parts are chained so part numbers stay in order; on failure the same part is
 * kept in `retryPart` and retried by the next flush/stop instead of silently
 * dropping audio.
 */
function flushStreamPart(isFinal = false) {
  if (!streamSession) return partChain;
  const part = retryPart || currentPart;
  if (!part || !part.blobs.length) return partChain;
  if (part === currentPart) currentPart = null;
  retryPart = null;

  const session = streamSession;
  const partNumber = session.nextPartNumber;
  const batches = [];
  let leftover = null;

  if (isFinal) {
    let remaining = part;
    while (remaining.size > STREAM_MAX_PART_BYTES) {
      const { take, rest } = takeLeadingBatch(remaining, STREAM_MAX_PART_BYTES);
      batches.push(take);
      remaining = rest;
    }
    if (remaining.size > 0) batches.push(remaining);
  } else if (part.size <= STREAM_MAX_PART_BYTES) {
    batches.push(part);
  } else {
    const { take, rest } = takeLeadingBatch(part, STREAM_MAX_PART_BYTES);
    batches.push(take);
    leftover = rest.size > 0 ? rest : null;
  }

  const uploadedSize = batches.reduce((total, batch) => total + batch.size, 0);

  partChain = partChain
    .then(async () => {
      const ackedBlobs = new Set();
      for (const batch of batches) {
        for (const blob of batch.blobs) ackedBlobs.add(blob);
      }
      const ackedWrites = part.writes.filter((_, index) =>
        ackedBlobs.has(part.blobs[index]),
      );
      const keys = (await Promise.all(ackedWrites)).filter(Boolean);

      let next = partNumber;
      for (const batch of batches) {
        await uploadPartWithRetry(
          session.uploadId,
          next,
          new Blob(batch.blobs, { type: session.mimeType }),
        );
        next += 1;
      }
      session.nextPartNumber = next;
      session.elapsedMs = Math.max(session.elapsedMs || 0, currentElapsed());
      await saveMeta('stream', session);
      // Server has these chunks now: free the local spool copies. Unuploaded
      // leftovers stay in `chunks` for recovery.
      await deleteChunkKeys(keys);
      chunks = chunks.filter((chunk) => !ackedBlobs.has(chunk));
      if (leftover) currentPart = mergeParts(leftover, currentPart);
      uploadedBytes += uploadedSize;
      streamError = '';
      emit({ uploadedBytes });
    })
    .catch((error) => {
      retryPart = part;
      streamError = error?.message || '边录边传中断';
      emit({ uploadError: streamError });
      if (isFinal) throw error;
    });

  return partChain;
}

async function flushAllStreamParts() {
  let guard = 0;
  while (retryPart || (currentPart && currentPart.blobs.length)) {
    guard += 1;
    if (guard > 2000) throw new Error('录音分片过多');
    await flushStreamPart(true);
  }
  await partChain;
  if (retryPart) {
    throw new Error(streamError || '还有分片未上传');
  }
}

async function completeStreaming({
  jobId,
  enqueue = false,
  subject,
  participantsText,
  attendees,
  attendeesConfirmed,
  recordedAt,
  topicHint,
  calendarEvent,
} = {}) {
  const targetJobId = jobId || streamSession?.jobId;
  if (!targetJobId) throw new Error('没有进行中的边录边传会话');
  const response = await fetch(
    `/api/meetings/uploads/${targetJobId}/complete`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enqueue,
        subject,
        participantsText,
        attendees,
        attendeesConfirmed,
        recordedAt,
        topicHint,
        calendarEvent,
      }),
    },
  );
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      `完成上传失败 (${response.status})${detail ? `: ${detail}` : ''}`,
    );
  }
  return response.json();
}

function streamPreviewUrl(jobId) {
  return `/api/meetings/jobs/${jobId}/audio`;
}

async function abortStreaming(jobId) {
  if (!jobId) return;
  try {
    await fetch(`/api/meetings/uploads/${jobId}/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Recording discarded' }),
    });
  } catch {
    // Best-effort; orphan cleanup handles leftovers.
  }
}

async function finalizeStreaming(durationMs) {
  const session = streamSession;
  const at = startedAt || new Date();
  const reason = stopReason || 'interrupt';

  try {
    await flushAllStreamParts();
    const completed = await completeStreaming({ enqueue: false });
    const size = completed?.audioSize || 0;

    // Persist the preview pointer before dropping the streaming spool so a
    // crash in between still leaves a recoverable record.
    await saveMeta('pending', {
      jobId: session.jobId,
      uploadId: session.uploadId,
      startedAt: at.toISOString(),
      durationMs,
      size,
      name: session.name,
    });

    const db = await openDb();
    if (db && batchId) await clearBatch(db, batchId);
    await deleteMeta('stream');

    const take = {
      file: null,
      url: streamPreviewUrl(session.jobId),
      durationMs,
      startedAt: at,
      size,
      remote: true,
    };
    const recorded = {
      takes: [take],
      durationMs,
      size,
      startedAt: at,
      remote: true,
      jobId: session.jobId,
    };
    priorTakes = [take];
    streamSession = null;
    currentPart = null;
    retryPart = null;
    stopStreamHeartbeat();

    let error = '';
    let notice = '';
    if (reason === 'mic') {
      error =
        '麦克风被系统收回（可能被其他应用占用或设备断开），录音已停止，已保留录到的部分。';
    } else if (reason === 'interrupt') {
      error = '录音被系统中断，已保留录到的部分。';
    } else if (reason === 'limit') {
      notice = '已达到最长录音时长（4 小时），已自动停止。';
    }

    emit({
      phase: 'preview',
      level: 0,
      elapsedMs: durationMs,
      recorded,
      error,
      notice,
      uploadedBytes,
    });
    loadTimetableHint(at, { preselect: true });
  } catch (error) {
    // Keep the stream meta + unacked chunks; a reload resumes the finish.
    partChain = Promise.resolve();
    emit({
      phase: 'error',
      level: 0,
      error: `录音已停止，但最后的分片上传失败：${
        error?.message || '网络错误'
      }。已上传部分保留在服务器，未上传部分在本地。检查网络后点「开始录音」重试，或刷新页面恢复。`,
    });
  }
}

async function restorePendingRecording(db, pending) {
  if (!pending?.jobId) return false;
  try {
    const at = new Date(pending.startedAt || Date.now());
    const duration = pending.durationMs || 0;
    const size = pending.size || 0;
    const take = {
      file: null,
      url: streamPreviewUrl(pending.jobId),
      durationMs: duration,
      startedAt: at,
      size,
      remote: true,
    };
    priorTakes = [take];
    batchId = pending.batchId || null;
    const recorded = {
      takes: [take],
      durationMs: duration,
      size,
      startedAt: at,
      remote: true,
      jobId: pending.jobId,
    };
    emit({
      phase: 'preview',
      level: 0,
      elapsedMs: duration,
      recorded,
      error: '',
      notice: '已恢复上次停止但未提交的录音。可以直接生成笔记。',
    });
    loadTimetableHint(at, { preselect: true });
    return true;
  } catch {
    await deleteMeta('pending');
    return false;
  }
}

async function resumeStreamingFromDb(db, session) {
  if (!session?.jobId || !session?.uploadId) {
    await deleteMeta('stream');
    return false;
  }

  let blob = null;
  if (session.takeId) {
    const rows = await getTakeChunks(db, session.takeId);
    if (rows.length) {
      blob = new Blob(rows, { type: session.mimeType || 'audio/webm' });
    }
  }

  let partNumber = session.nextPartNumber || 1;
  if (blob?.size) {
    let offset = 0;
    while (offset < blob.size) {
      const end = Math.min(offset + STREAM_PART_BYTES, blob.size);
      await uploadPartWithRetry(
        session.uploadId,
        partNumber,
        blob.slice(offset, end),
      );
      partNumber += 1;
      offset = end;
    }
  }

  if (partNumber === 1) {
    // Nothing ever reached the server; discard the empty session.
    await abortStreaming(session.jobId);
    await deleteMeta('stream');
    if (session.batchId) await clearBatch(db, session.batchId);
    return false;
  }

  session.nextPartNumber = partNumber;
  streamSession = session;
  startStreamHeartbeat();
  try {
    const completed = await completeStreaming({ enqueue: false });
    const size = completed?.audioSize || 0;
    const at = new Date(session.startedAt || Date.now());
    let duration = session.elapsedMs || 0;
    if (session.takeId) {
      const takeRow = await idbGet(db, 'takes', session.takeId);
      duration = Math.max(duration, takeRow?.elapsedMs || 0);
    }
    await saveMeta('pending', {
      jobId: session.jobId,
      uploadId: session.uploadId,
      startedAt: at.toISOString(),
      durationMs: duration,
      size,
      name: session.name,
      batchId: session.batchId || null,
    });
    if (session.batchId) await clearBatch(db, session.batchId);
    await deleteMeta('stream');
    streamSession = null;
    batchId = session.batchId || null;
    stopStreamHeartbeat();
    const take = {
      file: null,
      url: streamPreviewUrl(session.jobId),
      durationMs: duration,
      startedAt: at,
      size,
      remote: true,
    };
    priorTakes = [take];
    const recorded = {
      takes: [take],
      durationMs: duration,
      size,
      startedAt: at,
      remote: true,
      jobId: session.jobId,
    };
    emit({
      phase: 'preview',
      level: 0,
      elapsedMs: duration,
      recorded,
      error: '',
      notice: '已恢复上次未完成的录音，并补传了最后的分片。可以直接生成笔记。',
    });
    loadTimetableHint(at, { preselect: true });
    return true;
  } catch (error) {
    streamSession = null;
    throw error;
  }
}

async function restoreRecording() {
  if (state.phase !== 'idle') return;
  const db = await openDb();
  if (!db) return;

  // A finalized streaming take waiting for subject confirmation.
  try {
    const pendingMeta = await idbGet(db, 'meta', 'pending');
    if (pendingMeta?.value) {
      if (await restorePendingRecording(db, pendingMeta.value)) return;
    }
  } catch {
    // Fall through to the chunk spool.
  }

  // A streaming take interrupted by a reload / tab discard: finish uploading
  // whatever tail is still local, then hold it like a stop.
  try {
    const streamMeta = await idbGet(db, 'meta', 'stream');
    if (streamMeta?.value) {
      if (await resumeStreamingFromDb(db, streamMeta.value)) return;
    }
  } catch {
    return;
  }

  let meta;
  try {
    meta = await idbGet(db, 'meta', 'batch');
  } catch {
    return;
  }
  if (!meta?.value) return;
  if (meta.createdAt && Date.now() - meta.createdAt > RESTORE_MAX_AGE_MS) {
    await clearBatch(db, meta.value).catch(() => {});
    return;
  }

  const restored = [];
  try {
    const rows = await getBatchTakes(db, meta.value);
    for (const row of rows) {
      const parts = await getTakeChunks(db, row.id);
      if (!parts.length) continue;
      const type = row.mimeType || 'audio/webm';
      const blob = new Blob(parts, { type });
      if (!blob.size) continue;
      const at = new Date(row.startedAt || Date.now());
      const file = new File(
        [blob],
        recordingFilename(at, extensionForMime(type)),
        { type, lastModified: at.getTime() },
      );
      const url = URL.createObjectURL(blob);
      objectUrls.push(url);
      restored.push({
        file,
        url,
        durationMs: row.elapsedMs || 0,
        startedAt: at,
        size: blob.size,
      });
    }
  } catch {
    return;
  }

  if (!restored.length) {
    await clearBatch(db, meta.value).catch(() => {});
    return;
  }

  // The user may have started a new take while IndexedDB was loading; never
  // overwrite live state with a stale recovery.
  if (state.phase !== 'idle' || recorder) return;

  batchId = meta.value;
  priorTakes = restored;
  const recorded = aggregateTakes(restored);
  emit({
    phase: 'preview',
    level: 0,
    elapsedMs: recorded.durationMs,
    recorded,
    error: '',
    notice:
      '已恢复上次未上传的录音（页面曾被刷新或系统回收）。可以直接生成笔记，或继续补录。',
  });
  loadTimetableHint(restored[0].startedAt, { preselect: true });
}

/* ------------------------------------------------------------------ */
/* Media + timers                                                      */
/* ------------------------------------------------------------------ */

function stopTick() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function startTick() {
  stopTick();
  tickTimer = setInterval(() => {
    const elapsedMs = currentElapsed();
    if (elapsedMs !== state.elapsedMs) emit({ elapsedMs });
    if (
      elapsedMs >= MAX_RECORDING_MS &&
      (state.phase === 'recording' || state.phase === 'paused')
    ) {
      stopRecording('limit');
    }
  }, TICK_MS);
}

function stopMeter() {
  if (meterRaf) {
    cancelAnimationFrame(meterRaf);
    meterRaf = null;
  }
  if (meterSource) {
    try {
      meterSource.disconnect();
    } catch {
      // Already disconnected.
    }
    meterSource = null;
  }
  analyser = null;
  if (state.level !== 0) emit({ level: 0 });
}

function startMeter(audioStream) {
  stopMeter();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  try {
    audioCtx = audioCtx || new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const source = audioCtx.createMediaStreamSource(audioStream);
    const node = audioCtx.createAnalyser();
    node.fftSize = 512;
    source.connect(node);
    meterSource = source;
    analyser = node;
    const data = new Uint8Array(node.fftSize);
    const tick = () => {
      node.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) {
        const value = (data[i] - 128) / 128;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / data.length);
      const stamp = nowMs();
      if (stamp - lastLevelAt > LEVEL_THROTTLE_MS) {
        lastLevelAt = stamp;
        emit({ level: Math.min(1, rms * 4) });
      }
      meterRaf = requestAnimationFrame(tick);
    };
    meterRaf = requestAnimationFrame(tick);
  } catch {
    // A meter is a nicety; recording still works without it.
  }
}

async function acquireWakeLock() {
  if (typeof navigator === 'undefined' || !navigator.wakeLock?.request) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock?.addEventListener?.('release', () => {
      wakeLock = null;
    });
  } catch {
    // Screen wake lock is best-effort (battery saver / unsupported).
  }
}

function releaseWakeLock() {
  try {
    wakeLock?.release?.();
  } catch {
    // Already released.
  }
  wakeLock = null;
}

function installGuards() {
  if (guardsInstalled || typeof window === 'undefined') return;
  guardsInstalled = true;

  // A hard reload/close would interrupt the recorder (the IDB spool keeps the
  // audio, but the in-progress take stops) — warn first.
  window.addEventListener('beforeunload', (event) => {
    if (!isRecordingActive() && state.phase !== 'preview') return;
    event.preventDefault();
    event.returnValue = '';
  });

  // Timers and the AudioContext can be throttled/suspended in a hidden tab.
  // Elapsed time is derived from timestamps, so it catches up; on return
  // re-acquire the wake lock and resume audio processing.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (isRecordingActive()) acquireWakeLock();
    if (audioCtx?.state === 'suspended') audioCtx.resume().catch(() => {});
  });
}

function cleanupMedia() {
  stopTick();
  stopMeter();
  releaseWakeLock();
  if (recorder) {
    recorder.ondataavailable = null;
    recorder.onstop = null;
    recorder.onerror = null;
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Nothing to stop.
      }
    }
    recorder = null;
  }
  if (stream) {
    stream.getAudioTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    stream = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  analyser = null;
}

async function loadTimetableHint(at, { preselect = false } = {}) {
  try {
    const response = await fetch(
      `/api/meetings/current-subject?at=${encodeURIComponent(at.toISOString())}`,
    );
    if (!response.ok) return null;
    const data = await response.json();
    emit({ hint: data });
    if (preselect && !subjectTouched && data?.subject) {
      emit({ subject: data.subject });
    }
    return data;
  } catch {
    return null;
  }
}

/** Refresh the "current lesson" hint while idle (no preselection). */
export function refreshRecordingHint() {
  if (state.phase !== 'idle') return;
  loadTimetableHint(new Date());
}

/**
 * @param {{append?: boolean}} options `append` keeps the recovered/previous
 * takes and adds this recording as another part (used after a reload).
 */
export async function startRecording({ append = false } = {}) {
  if (starting || recorder) return;
  // Streamed takes already live on the server; appending would need a second
  // upload record. The UI hides this path; guard it for safety.
  if (append && state.recorded?.remote) return;
  // A stopped streaming take whose final parts failed to upload: retry the
  // finish instead of starting a fresh session over the recovered audio.
  if (streamSession) {
    starting = true;
    emit({
      phase: 'processing',
      error: '',
      notice: '正在重试上传最后的分片…',
    });
    try {
      await finalizeStreaming(accumulatedMs);
    } finally {
      starting = false;
    }
    return;
  }
  if (!isMediaSupported()) {
    emit({
      phase: 'error',
      error: '当前浏览器或访问方式不支持录音（需要 HTTPS 和 MediaRecorder）。',
    });
    return;
  }

  starting = true;
  const startSession = ++session;
  priorTakes = append ? state.recorded?.takes || [] : [];
  emit({
    phase: 'requesting',
    error: '',
    notice: '',
    canPause: typeof window.MediaRecorder.prototype.pause === 'function',
  });

  try {
    const audioStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    // A discard/new attempt can only race the permission prompt; drop the
    // stream instead of starting a recording the user no longer wants.
    if (startSession !== session) {
      audioStream.getTracks().forEach((track) => track.stop());
      return;
    }
    const picked = pickRecorderMimeType(window.MediaRecorder);
    const nextRecorder = picked
      ? new window.MediaRecorder(audioStream, { mimeType: picked })
      : new window.MediaRecorder(audioStream);

    stream = audioStream;
    recorder = nextRecorder;
    mimeType = nextRecorder.mimeType || picked || 'audio/webm';
    chunks = [];
    startedAt = new Date();
    accumulatedMs = 0;
    segmentStart = nowMs();
    finalized = false;
    stopReason = null;
    if (!append) {
      subjectTouched = false;
      batchId = null;
      currentTakeId = null;
    }

    if (append && batchId) {
      await beginTake(priorTakes.length, startedAt, mimeType);
    } else {
      await beginBatch();
      await beginTake(0, startedAt, mimeType);
    }
    if (startSession !== session) {
      cleanupMedia();
      return;
    }

    // Start the streaming session before the first chunk arrives. If init
    // fails (offline, server error), fall back to local recording + upload.
    streamSession = null;
    streamError = '';
    currentPart = null;
    retryPart = null;
    partChain = Promise.resolve();
    uploadedBytes = 0;
    if (!append) {
      streamSession = await initStreamingSession(
        recordingFilename(startedAt, extensionForMime(mimeType)),
        mimeType,
        startedAt,
      );
      if (startSession !== session) {
        cleanupMedia();
        void abortStreaming(streamSession?.jobId);
        streamSession = null;
        return;
      }
    }

    nextRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size) {
        chunks.push(event.data);
        const write = persistChunk(event.data);
        updateTake({ elapsedMs: currentElapsed() });
        if (streamSession) {
          const part = ensurePart();
          part.blobs.push(event.data);
          part.size += event.data.size;
          part.writes.push(write);
          if (part.size >= STREAM_PART_BYTES) flushStreamPart(false);
        }
      }
    };
    nextRecorder.onstop = () => finalizeRecording();
    nextRecorder.onerror = () => {
      if (isRecordingActive()) stopRecording('interrupt');
    };

    // If the OS/browser revokes the microphone (another app takes it, device
    // unplugged), the track ends — stop gracefully and keep what we have.
    audioStream.getAudioTracks().forEach((track) => {
      track.onended = () => {
        if (isRecordingActive()) stopRecording('mic');
      };
    });

    nextRecorder.start(5000);
    installGuards();
    startMeter(audioStream);
    startTick();
    acquireWakeLock();
    emit({
      phase: 'recording',
      elapsedMs: 0,
      level: 0,
      startedAt,
      recorded: append ? state.recorded : null,
      subject: append ? state.subject : '',
      hint: append ? state.hint : null,
      participantsText: append ? state.participantsText : '',
      attendees: append ? state.attendees : [],
      attendeesConfirmed: append ? state.attendeesConfirmed : false,
      error: '',
      notice: '',
      uploadedBytes: 0,
      uploadError: '',
    });
    loadTimetableHint(startedAt);
  } catch (error) {
    cleanupMedia();
    emit({
      phase: 'error',
      error:
        error?.name === 'NotAllowedError'
          ? '没有麦克风权限，请在浏览器允许后重试。'
          : error?.message || '无法开始录音。',
    });
  } finally {
    starting = false;
  }
}

export function pauseRecording() {
  if (!recorder || recorder.state !== 'recording') return;
  if (typeof recorder.pause !== 'function') return;
  recorder.pause();
  if (segmentStart) {
    accumulatedMs += nowMs() - segmentStart;
    segmentStart = null;
  }
  updateTake({ elapsedMs: accumulatedMs });
  stopTick();
  stopMeter();
  emit({ phase: 'paused', elapsedMs: accumulatedMs });
}

export function resumeRecording() {
  if (!recorder || recorder.state !== 'paused') return;
  recorder.resume();
  segmentStart = nowMs();
  if (stream) startMeter(stream);
  startTick();
  acquireWakeLock();
  emit({ phase: 'recording' });
}

export function stopRecording(reason = 'user') {
  if (!recorder) return;
  if (stopReason == null) stopReason = reason;
  if (segmentStart) {
    accumulatedMs += nowMs() - segmentStart;
    segmentStart = null;
  }
  updateTake({ elapsedMs: accumulatedMs });
  stopTick();
  stopMeter();
  releaseWakeLock();
  emit({ phase: 'processing', elapsedMs: accumulatedMs });
  try {
    recorder.stop();
  } catch {
    finalizeRecording();
  }
  // Some browsers occasionally swallow `stop`; never stay stuck on
  // "processing" when the chunks are still in memory.
  if (processingWatchdog) clearTimeout(processingWatchdog);
  processingWatchdog = setTimeout(() => {
    processingWatchdog = null;
    if (state.phase === 'processing' && !finalized) finalizeRecording();
  }, 8000);
}

function finalizeRecording() {
  if (finalized) return;
  finalized = true;
  if (processingWatchdog) {
    clearTimeout(processingWatchdog);
    processingWatchdog = null;
  }
  if (segmentStart) {
    accumulatedMs += nowMs() - segmentStart;
    segmentStart = null;
  }
  const durationMs = accumulatedMs;
  const reason = stopReason || 'interrupt';
  const at = startedAt || new Date();

  // Streaming take: upload the remaining tail, finalize the object, and use a
  // presigned URL for preview. No full local blob is built (uploaded parts have
  // already been removed from the local spool).
  if (streamSession) {
    chunks = [];
    cleanupMedia();
    void finalizeStreaming(durationMs);
    return;
  }

  const blob = buildRecordingBlob(chunks, mimeType || 'audio/webm');
  const takeId = currentTakeId;
  chunks = [];
  cleanupMedia();

  if (!blob.size) {
    if (takeId) {
      writeChain = writeChain
        .then(async () => {
          const db = await openDb();
          if (!db) return;
          await idbPut(db, 'takes', {
            id: takeId,
            batchId,
            index: priorTakes.length,
            startedAt: at.toISOString(),
            mimeType,
            elapsedMs: durationMs,
            done: true,
            empty: true,
          });
        })
        .catch(() => {});
    }
    emit({
      phase: 'error',
      level: 0,
      error: '没有录到音频，请重试。',
    });
    return;
  }

  const file = new File(
    [blob],
    recordingFilename(at, extensionForMime(mimeType)),
    { type: mimeType || 'audio/webm', lastModified: at.getTime() },
  );
  const url = URL.createObjectURL(blob);
  objectUrls.push(url);

  const take = { file, url, durationMs, startedAt: at, size: blob.size };
  const takes = [...priorTakes, take];
  const recorded = aggregateTakes(takes);
  priorTakes = takes;
  currentTakeId = null;
  writeChain = writeChain
    .then(async () => {
      const db = await openDb();
      if (!db || !takeId) return;
      const row = await idbGet(db, 'takes', takeId);
      if (!row) return;
      await idbPut(db, 'takes', {
        ...row,
        elapsedMs: durationMs,
        mimeType,
        done: true,
      });
    })
    .catch(() => {});

  let error = '';
  let notice = '';
  if (reason === 'mic') {
    error =
      '麦克风被系统收回（可能被其他应用占用或设备断开），录音已停止，已保留录到的部分。';
  } else if (reason === 'interrupt') {
    error = '录音被系统中断，已保留录到的部分。';
  } else if (reason === 'limit') {
    notice = '已达到最长录音时长（4 小时），已自动停止。';
  }

  emit({
    phase: 'preview',
    level: 0,
    elapsedMs: recorded.durationMs,
    recorded,
    error,
    notice,
  });
  // Re-resolve at the recording start time; this also pre-selects the subject
  // unless the user already changed it.
  loadTimetableHint(at, { preselect: true });
}

export function discardRecording() {
  cleanupMedia();
  const batch = batchId;
  const jobId = streamSession?.jobId || state.recorded?.jobId;
  if (jobId) void abortStreaming(jobId);
  void deleteMeta('stream');
  void deleteMeta('pending');
  stopStreamHeartbeat();
  streamSession = null;
  streamError = '';
  currentPart = null;
  retryPart = null;
  partChain = Promise.resolve();
  uploadedBytes = 0;
  revokeObjectUrls();
  chunks = [];
  finalized = false;
  stopReason = null;
  starting = false;
  session += 1;
  priorTakes = [];
  currentTakeId = null;
  batchId = null;
  if (batch) {
    openDb()
      .then((db) => (db ? clearBatch(db, batch) : null))
      .catch(() => {});
  }
  emit({
    ...IDLE,
    canPause: state.canPause,
  });
}

export function setRecordingSubject(value) {
  subjectTouched = true;
  emit({ subject: value });
}

export function setRecordingParticipants(value) {
  emit({ participantsText: value });
}

export function setRecordingAttendees(value) {
  emit({ attendees: Array.isArray(value) ? value : [] });
}

export function setRecordingAttendeesConfirmed(value) {
  emit({ attendeesConfirmed: Boolean(value) });
}

export function setRecordingTopicHint(value) {
  emit({ topicHint: String(value || '') });
}

export function setRecordingCalendarEvent(value) {
  emit({ calendarEvent: value || null });
}

export function clearRecordingError() {
  emit({ error: '' });
}

export async function submitRecording({ chunkConfig, onJobCreated }) {
  const recorded = state.recorded;
  if (!recorded || state.phase === 'uploading') return;
  emit({ phase: 'uploading', error: '', notice: '' });

  // Streaming take: the audio object is already on the server (completed at
  // stop). Submitting only confirms subject/participants and enqueues it.
  if (recorded.remote && recorded.jobId) {
    try {
      await completeStreaming({
        jobId: recorded.jobId,
        enqueue: true,
        subject: state.subject,
        participantsText: state.participantsText,
        attendees: state.attendees,
        attendeesConfirmed: state.attendeesConfirmed,
        recordedAt: recorded.startedAt.toISOString(),
        topicHint: state.topicHint,
        calendarEvent: state.calendarEvent,
      });
      await deleteMeta('pending');
      await deleteMeta('stream');
      revokeObjectUrls();
      finalized = false;
      stopReason = null;
      session += 1;
      priorTakes = [];
      batchId = null;
      uploadedBytes = 0;
      emit({
        ...IDLE,
        canPause: state.canPause,
        notice: '已提交，正在转写。完成后会出现在下方的任务和会议列表。',
      });
    } catch (error) {
      emit({
        phase: 'preview',
        error: error?.message || '提交失败，请重试。',
      });
    }
    return;
  }

  const useChunked = Boolean(
    chunkConfig && recorded.size >= chunkConfig.chunkThreshold,
  );
  try {
    await startUpload({
      audioFiles: recorded.takes.map((take) => take.file),
      supplementaryFiles: [],
      participantsText: state.participantsText,
      attendees: state.attendees,
      attendeesConfirmed: state.attendeesConfirmed,
      subject: state.subject,
      topicHint: state.topicHint,
      calendarEvent: state.calendarEvent,
      chunkConfig,
      useChunked,
      onJobCreated,
    });
    const batch = batchId;
    revokeObjectUrls();
    finalized = false;
    stopReason = null;
    session += 1;
    priorTakes = [];
    currentTakeId = null;
    batchId = null;
    if (batch) {
      openDb()
        .then((db) => (db ? clearBatch(db, batch) : null))
        .catch(() => {});
    }
    emit({
      ...IDLE,
      canPause: state.canPause,
      notice: '已上传，正在转写。完成后会出现在下方的任务和会议列表。',
    });
  } catch (error) {
    emit({
      phase: 'preview',
      error: error?.message || '上传失败，请重试。',
    });
  }
}
