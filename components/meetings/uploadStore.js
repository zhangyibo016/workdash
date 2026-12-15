'use client';

/**
 * Module-level upload engine for meeting submissions.
 *
 * Why this is not component state: Next.js client-side navigation unmounts the
 * page components, but keeps the document (and this module) alive. Holding the
 * in-flight XHRs and the progress snapshot here means switching to another page
 * no longer strands the upload: it keeps running, and when the user comes back
 * the uploader re-subscribes to live progress. A full page reload cannot resume
 * a browser upload (the File handles are gone), so the persisted record is
 * surfaced as "interrupted" and the orphaned multipart session is aborted.
 *
 * Large files: every part is retried; a part whose socket stalls (no bytes for
 * STALL_TIMEOUT_MS) is aborted and retried instead of hanging forever; and when
 * a part finally fails the multipart session is KEPT, so 「继续上传」 resumes
 * from the parts already stored server-side instead of restarting the file.
 */

const STORAGE_KEY = 'workdash:meeting-upload:v1';

// 499 = "client closed request", usually an intermediate proxy/tunnel dropping
// the connection mid-PUT (Cloudflare, ingress). The part is idempotent, so retry.
const RETRYABLE_STATUS = new Set([
  408, 425, 429, 499, 500, 502, 503, 504, 520, 521, 522, 523, 524,
]);
const MAX_PART_RETRIES = 5;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;
// A 8 MiB part on a slow (0.1 MB/s) uplink takes ~80s, but progress events keep
// arriving. No bytes at all for this long means the connection is dead.
const STALL_TIMEOUT_MS = 60000;
// Terminal states stay in the toast this long, then fade out.
const TOAST_TTL_MS = 10000;
const RESET_DONE_MS = 12000;

const IDLE = Object.freeze({
  status: 'idle',
  jobId: null,
  fileName: null,
  total: 0,
  loaded: 0,
  percent: 0,
  speedBytesPerSec: 0,
  etaSeconds: null,
  label: null,
  error: null,
  startedAt: null,
  toastDismissed: false,
});

let state = IDLE;
let controller = null;
let progressRef = { loaded: 0, time: 0 };
let idleTimer = null;
let toastTimer = null;
let lastPersist = 0;
// Everything needed to resume a chunked submission in this page session. File
// handles cannot survive a reload, so this intentionally stays in memory.
let plan = null;
const listeners = new Set();

export function subscribeUpload(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getUploadState() {
  return state;
}

export function getServerUploadState() {
  return IDLE;
}

export function hasResumableUpload() {
  return !!plan && state.status === 'error';
}

function persist(force = false) {
  if (typeof window === 'undefined') return;
  const now = Date.now();
  if (!force && now - lastPersist < 1000) return;
  lastPersist = now;
  try {
    if (state.status === 'idle') {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          status: state.status,
          jobId: state.jobId,
          fileName: state.fileName,
          total: state.total,
          loaded: state.loaded,
          percent: state.percent,
          label: state.label,
          error: state.error,
          startedAt: state.startedAt,
        }),
      );
    }
  } catch {
    // Storage can be full/disabled; progress still works in memory.
  }
}

function emit(patch, { forcePersist = false } = {}) {
  state = { ...state, ...patch };
  persist(forcePersist);
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A broken subscriber must not stop the upload.
    }
  }
}

function notify() {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // ignore
    }
  }
}

/** Clear the terminal state shown in the UI (does not touch a running upload). */
export function resetUploadState() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (state.status === 'uploading' || state.status === 'finalizing') return;
  state = IDLE;
  persist(true);
  notify();
}

/** Hide the floating toast without discarding the uploader's resume state. */
export function dismissUploadToast() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (state.toastDismissed) return;
  emit({ toastDismissed: true });
}

function scheduleTerminalTimers() {
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (
      state.status === 'uploading' ||
      state.status === 'finalizing' ||
      state.status === 'idle'
    ) {
      return;
    }
    emit({ toastDismissed: true });
  }, TOAST_TTL_MS);

  if (idleTimer) clearTimeout(idleTimer);
  if (state.status === 'done') {
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (state.status === 'done') resetUploadState();
    }, RESET_DONE_MS);
  }
}

export function cancelUpload() {
  if (controller) controller.abort();
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function updateProgress(loaded, total, label) {
  const now = Date.now();
  const previous = progressRef || { loaded: 0, time: now };
  const elapsed = Math.max((now - previous.time) / 1000, 0.001);
  const delta = Math.max(loaded - previous.loaded, 0);
  const instantSpeed = delta / elapsed;
  progressRef = { loaded, time: now };

  const previousSpeed = state.speedBytesPerSec || instantSpeed;
  const speedBytesPerSec = previousSpeed
    ? previousSpeed * 0.7 + instantSpeed * 0.3
    : instantSpeed;
  const remaining = Math.max(total - loaded, 0);

  emit({
    loaded,
    total,
    percent: total ? Math.min(100, Math.round((loaded / total) * 100)) : 0,
    speedBytesPerSec,
    etaSeconds:
      speedBytesPerSec > 0 && remaining > 0 ? remaining / speedBytesPerSec : 0,
    label: label ?? state.label,
  });
}

/**
 * PUT a single Blob as raw binary with progress. Retries on network errors and
 * transient (429/5xx) statuses with exponential backoff. A watchdog aborts a
 * part whose connection stops moving so it can be retried instead of hanging.
 */
function putBlob(url, blob, { headers = {}, onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    request.responseType = 'json';
    for (const [key, value] of Object.entries(headers)) {
      request.setRequestHeader(key, value);
    }

    let stalled = false;
    let stallTimer = null;
    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        request.abort();
      }, STALL_TIMEOUT_MS);
    };
    const clearStallTimer = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    request.upload.onprogress = (event) => {
      armStallTimer();
      if (event.lengthComputable && onProgress) {
        onProgress(event.loaded, event.total);
      }
    };

    request.onload = () => {
      clearStallTimer();
      if (request.status >= 200 && request.status < 300) {
        resolve({ status: request.status, body: request.response });
      } else {
        const err = new Error(
          (request.response && request.response.error) ||
            `PUT failed (${request.status})`,
        );
        err.status = request.status;
        reject(err);
      }
    };

    request.onerror = () => {
      clearStallTimer();
      const err = new Error('Network error');
      err.status = 0;
      reject(err);
    };
    request.onabort = () => {
      clearStallTimer();
      const err = new Error(
        stalled
          ? `Connection stalled (no data for ${Math.round(STALL_TIMEOUT_MS / 1000)}s)`
          : 'Upload cancelled',
      );
      err.status = 0;
      err.cancelled = !stalled;
      reject(err);
    };

    if (signal) {
      if (signal.aborted) {
        request.abort();
        return;
      }
      signal.addEventListener('abort', () => request.abort(), { once: true });
    }

    armStallTimer();
    request.send(blob);
  });
}

async function putBlobWithRetry(url, blob, options) {
  let lastError;
  for (let attempt = 0; attempt <= MAX_PART_RETRIES; attempt += 1) {
    try {
      return await putBlob(url, blob, options);
    } catch (error) {
      lastError = error;
      if (error.cancelled || options?.signal?.aborted) throw error;
      const retryable =
        error.status === 0 || RETRYABLE_STATUS.has(error.status);
      if (!retryable || attempt === MAX_PART_RETRIES) throw error;
      const backoff = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw lastError;
}

function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  }).then((res) =>
    res.json().then((data) => {
      if (!res.ok)
        throw new Error(data.error || `Request failed (${res.status})`);
      return { status: res.status, body: data };
    }),
  );
}

function postEmpty(url) {
  return fetch(url, { method: 'POST' }).then((res) =>
    res.json().then((data) => {
      if (!res.ok)
        throw new Error(data.error || `Request failed (${res.status})`);
      return { status: res.status, body: data };
    }),
  );
}

/** Uploaded part numbers for one multipart upload (resume support). */
async function uploadedParts(meetingUploadId) {
  try {
    const res = await fetch(`/api/meetings/uploads/${meetingUploadId}`, {
      cache: 'no-store',
    });
    if (!res.ok) return { status: 'unknown', parts: [] };
    const data = await res.json();
    return {
      status: data?.upload?.status || 'unknown',
      parts: Array.isArray(data?.parts) ? data.parts : [],
    };
  } catch {
    return { status: 'unknown', parts: [] };
  }
}

function uploadFilesLegacy(formData, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', '/api/meetings/process');
    request.responseType = 'json';

    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(event.loaded, event.total);
      }
    };

    request.onload = () => {
      const payload = request.response || {};
      if (request.status >= 200 && request.status < 300) {
        resolve(payload);
        return;
      }
      reject(new Error(payload.error || `Upload failed (${request.status})`));
    };

    request.onerror = () =>
      reject(new Error('Upload failed due to a network error'));
    request.onabort = () => reject(new Error('Upload cancelled'));
    request.send(formData);
  });
}

/**
 * Run (or resume) one chunked submission. Parts already stored server-side are
 * skipped, so retrying a 190 MB file continues from the first missing part.
 */
async function runChunkedPlan(activePlan, signal) {
  const { jobId, uploads, audioFiles, supplementaryFiles, chunkSize } =
    activePlan;
  const totalBytes = activePlan.totalBytes;

  let cumulativeLoaded = 0;
  for (const upload of uploads) {
    if (signal.aborted) throw new Error('Upload cancelled');

    const file =
      upload.kind === 'audio'
        ? audioFiles[upload.fileIndex]
        : supplementaryFiles[upload.fileIndex];
    const fileLabel =
      uploads.length > 1
        ? ` (${upload.kind === 'audio' ? 'audio' : 'supp'} ${upload.fileIndex + 1}/${uploads.length})`
        : '';

    const existing = await uploadedParts(upload.id);
    if (existing.status === 'uploaded') {
      cumulativeLoaded += file.size;
      updateProgress(cumulativeLoaded, totalBytes, `${fileLabel} · uploaded`);
      continue;
    }

    if (upload.mode === 'single') {
      const baseLoaded = cumulativeLoaded;
      try {
        await putBlobWithRetry(`/api/meetings/uploads/${upload.id}`, file, {
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
          },
          onProgress: (loaded) => {
            updateProgress(baseLoaded + loaded, totalBytes, fileLabel);
          },
          signal,
        });
      } catch (error) {
        throw new Error(
          `${fileLabel.trim() || 'file'}: ${error.message}`.trim(),
        );
      }
      cumulativeLoaded += file.size;
      continue;
    }

    const storedParts = new Set(existing.parts);
    const expectedParts = upload.expectedParts;
    const baseLoaded = cumulativeLoaded;
    for (let n = 1; n <= expectedParts; n += 1) {
      if (signal.aborted) throw new Error('Upload cancelled');
      if (storedParts.has(n)) continue;

      const start = (n - 1) * chunkSize;
      const end = Math.min(start + chunkSize, file.size);
      const chunk = file.slice(start, end);
      const partLabel = `${fileLabel} · part ${n}/${expectedParts}`;
      const partBase = baseLoaded + (n - 1) * chunkSize;
      try {
        await putBlobWithRetry(
          `/api/meetings/uploads/${upload.id}/parts/${n}`,
          chunk,
          {
            headers: { 'Content-Type': 'application/octet-stream' },
            onProgress: (loaded) => {
              updateProgress(partBase + loaded, totalBytes, partLabel);
            },
            signal,
          },
        );
      } catch (error) {
        throw new Error(`${partLabel.trim()}: ${error.message}`.trim());
      }
    }
    cumulativeLoaded += file.size;
  }

  emit({
    loaded: totalBytes,
    total: totalBytes,
    percent: 100,
    status: 'finalizing',
    label: 'Finalizing...',
  });
  const completeRes = await postEmpty(
    `/api/meetings/uploads/${jobId}/complete`,
  );
  return completeRes.body;
}

async function submitChunked({
  audioFiles,
  supplementaryFiles,
  participantsText,
  attendees = [],
  attendeesConfirmed = false,
  subject,
  topicHint = '',
  calendarEvent = null,
  chunkConfig,
  signal,
}) {
  const { maxBytes } = chunkConfig;
  for (const file of audioFiles) {
    if (file.size > maxBytes) {
      throw new Error(
        `${file.name} exceeds the ${formatBytes(maxBytes)} limit`,
      );
    }
  }

  const totalBytes = [...audioFiles, ...supplementaryFiles].reduce(
    (sum, file) => sum + (file.size || 0),
    0,
  );
  const submissionId =
    (typeof crypto !== 'undefined' && crypto.randomUUID?.()) ||
    `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const initBody = {
    submissionId,
    audioFiles: audioFiles.map((f) => ({
      name: f.name,
      size: f.size,
      type: f.type,
    })),
    supplementaryFiles: supplementaryFiles.map((f) => ({
      name: f.name,
      size: f.size,
      type: f.type,
    })),
    participantsText: participantsText.trim() || undefined,
    attendees: attendeesConfirmed || attendees.length ? attendees : undefined,
    attendeesConfirmed: attendeesConfirmed || undefined,
    subject: subject || undefined,
    topicHint: topicHint.trim() || undefined,
    calendarEvent: calendarEvent || undefined,
    // Audio file mtime is the best available proxy for the real recording
    // start; the pipeline falls back to upload time when it is missing.
    recordedAt: audioFiles.length
      ? new Date(
          Math.min(...audioFiles.map((f) => f.lastModified || Date.now())),
        ).toISOString()
      : undefined,
  };

  const initRes = await postJson('/api/meetings/uploads/init', initBody);
  const { jobId, uploads } = initRes.body;
  emit({ jobId, total: totalBytes }, { forcePersist: true });

  // Keep everything needed to resume this submission in this page session.
  plan = {
    jobId,
    uploads,
    audioFiles,
    supplementaryFiles,
    chunkSize: chunkConfig.chunkSize,
    totalBytes,
  };

  try {
    return await runChunkedPlan(plan, signal);
  } catch (err) {
    if (signal.aborted) {
      // A real user cancel: release the multipart session.
      await postJson(`/api/meetings/uploads/${jobId}/abort`, {
        error: 'Upload cancelled',
      }).catch(() => {});
      plan = null;
    }
    // On a network/part error the plan stays set: the server keeps the parts,
    // and 「继续上传」 resumes from there.
    throw err;
  }
}

async function submitLegacy({
  audioFiles,
  supplementaryFiles,
  participantsText,
  attendees = [],
  attendeesConfirmed = false,
  subject,
  topicHint = '',
  calendarEvent = null,
}) {
  const formData = new FormData();
  audioFiles.forEach((file, index) => {
    formData.append(index === 0 ? 'audio' : `audio-${index}`, file);
  });
  supplementaryFiles.forEach((file, index) => {
    formData.append(
      index === 0 ? 'supplementary' : `supplementary-${index}`,
      file,
    );
  });
  if (participantsText.trim()) {
    formData.append('participants', participantsText.trim());
  }
  if (attendeesConfirmed || attendees.length) {
    formData.append('attendees', JSON.stringify(attendees));
    formData.append('attendeesConfirmed', 'true');
  }
  if (subject) {
    formData.append('subject', subject);
  }
  if (topicHint.trim()) {
    formData.append('topicHint', topicHint.trim());
  }
  if (calendarEvent) {
    formData.append('calendarEvent', JSON.stringify(calendarEvent));
  }
  if (audioFiles.length) {
    // Same proxy as the chunked flow: the earliest file mtime is the recording
    // start, so a class note is dated by when it was recorded, not uploaded.
    const startedAt = Math.min(
      ...audioFiles.map((file) => file.lastModified || Date.now()),
    );
    formData.append('recordedAt', new Date(startedAt).toISOString());
  }

  return uploadFilesLegacy(formData, (loaded, total) =>
    updateProgress(loaded, total),
  );
}

function beginUploadState(fileName, totalBytes) {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  progressRef = { loaded: 0, time: Date.now() };
  emit(
    {
      ...IDLE,
      status: 'uploading',
      fileName,
      total: totalBytes,
      loaded: 0,
      percent: 0,
      startedAt: Date.now(),
    },
    { forcePersist: true },
  );
}

function finishDone(payload, totalBytes, onJobCreated) {
  emit(
    {
      status: 'done',
      loaded: totalBytes,
      total: totalBytes,
      percent: 100,
      label: 'Uploaded',
      etaSeconds: 0,
      error: null,
    },
    { forcePersist: true },
  );
  scheduleTerminalTimers();
  try {
    onJobCreated?.(payload);
  } catch {
    // Callback belongs to a component that may already be unmounted.
  }
}

function finishError(error, cancelled) {
  emit(
    {
      status: cancelled ? 'cancelled' : 'error',
      error: cancelled
        ? 'Upload cancelled'
        : error instanceof Error
          ? error.message
          : String(error),
      label: null,
    },
    { forcePersist: true },
  );
  scheduleTerminalTimers();
}

/**
 * Start a submission. Safe to call from an unmounting component: the work is
 * owned by this module, not by React.
 */
export async function startUpload({
  audioFiles,
  supplementaryFiles,
  participantsText = '',
  attendees = [],
  attendeesConfirmed = false,
  subject = '',
  topicHint = '',
  calendarEvent = null,
  chunkConfig,
  useChunked,
  onJobCreated,
}) {
  if (state.status === 'uploading' || state.status === 'finalizing') {
    throw new Error('An upload is already in progress');
  }
  if (!audioFiles.length) throw new Error('No audio file selected');

  // A previous failed submission still holds a multipart session; release it
  // before starting a different file.
  if (plan) {
    const stale = plan;
    plan = null;
    postJson(`/api/meetings/uploads/${stale.jobId}/abort`, {
      error: 'Superseded by a new upload',
    }).catch(() => {});
  }

  const totalBytes = [...audioFiles, ...supplementaryFiles].reduce(
    (sum, file) => sum + (file.size || 0),
    0,
  );
  const fileName =
    audioFiles.length > 1
      ? `${audioFiles[0].name} +${audioFiles.length - 1}`
      : audioFiles[0].name;

  beginUploadState(fileName, totalBytes);
  controller = new AbortController();
  const { signal } = controller;

  try {
    const payload = useChunked
      ? await submitChunked({
          audioFiles,
          supplementaryFiles,
          participantsText,
          attendees,
          attendeesConfirmed: attendeesConfirmed || attendees.length > 0,
          subject,
          topicHint,
          calendarEvent,
          chunkConfig,
          signal,
        })
      : await submitLegacy({
          audioFiles,
          supplementaryFiles,
          participantsText,
          attendees,
          attendeesConfirmed: attendeesConfirmed || attendees.length > 0,
          subject,
          topicHint,
          calendarEvent,
        });

    controller = null;
    if (useChunked) plan = null;
    finishDone(payload, totalBytes, onJobCreated);
    return payload;
  } catch (err) {
    controller = null;
    finishError(err, signal.aborted);
    throw err;
  }
}

/** Resume a chunked submission after a transient failure (same page session). */
export async function resumeUpload(onJobCreated) {
  if (!plan || state.status === 'uploading' || state.status === 'finalizing') {
    return null;
  }
  const activePlan = plan;
  beginUploadState(state.fileName, activePlan.totalBytes);
  controller = new AbortController();
  const { signal } = controller;

  try {
    const payload = await runChunkedPlan(activePlan, signal);
    controller = null;
    plan = null;
    finishDone(payload, activePlan.totalBytes, onJobCreated);
    return payload;
  } catch (err) {
    controller = null;
    finishError(err, signal.aborted);
    throw err;
  }
}

/** Give up on a failed submission and release its server-side parts. */
export async function discardUpload() {
  const activePlan = plan;
  plan = null;
  if (activePlan?.jobId) {
    await postJson(`/api/meetings/uploads/${activePlan.jobId}/abort`, {
      error: state.error || 'Upload abandoned',
    }).catch(() => {});
  }
  resetUploadState();
}

/**
 * Restore the previous session's record. Only runs in the browser, once per
 * document. An upload that was mid-flight when the page was reloaded cannot be
 * resumed (the File objects are gone), so abort its multipart session and tell
 * the user to pick the file again.
 */
function restore() {
  if (typeof window === 'undefined') return;
  let parsed = null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!parsed) return;

  if (parsed.status === 'uploading' || parsed.status === 'finalizing') {
    if (parsed.jobId) {
      fetch(`/api/meetings/uploads/${parsed.jobId}/abort`, {
        method: 'POST',
      }).catch(() => {});
    }
    state = {
      ...IDLE,
      status: 'interrupted',
      jobId: parsed.jobId || null,
      fileName: parsed.fileName || null,
      total: parsed.total || 0,
      loaded: parsed.loaded || 0,
      percent: parsed.percent || 0,
      startedAt: parsed.startedAt || null,
      error: '页面刷新或关闭导致上传中断，请重新选择文件上传。',
    };
    persist(true);
    scheduleTerminalTimers();
  } else if (parsed.status === 'error') {
    state = {
      ...IDLE,
      status: 'error',
      jobId: parsed.jobId || null,
      fileName: parsed.fileName || null,
      total: parsed.total || 0,
      loaded: parsed.loaded || 0,
      percent: parsed.percent || 0,
      startedAt: parsed.startedAt || null,
      error: parsed.error || '上传失败',
    };
    persist(true);
    scheduleTerminalTimers();
  } else {
    persist(true);
  }
}

restore();
