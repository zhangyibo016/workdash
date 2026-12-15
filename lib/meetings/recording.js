/**
 * Pure helpers for the in-page class recording (MediaRecorder) UI.
 */

const pad2 = (value) => String(value).padStart(2, '0');

/** `mm:ss`, or `h:mm:ss` once the take passes an hour. */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = Math.floor(total % 60);
  return hours > 0
    ? `${hours}:${pad2(minutes)}:${pad2(seconds)}`
    : `${pad2(minutes)}:${pad2(seconds)}`;
}

/**
 * File name carries the recording START wall-clock time, so the pipeline's
 * `recordedAt` and the note date line up with the class that was recorded.
 */
export function recordingFilename(startedAt, extension = 'webm') {
  const date = startedAt instanceof Date ? startedAt : new Date(startedAt);
  const ext = String(extension || 'webm').replace(/^\./, '') || 'webm';
  if (Number.isNaN(date.getTime())) return `课堂录音.${ext}`;
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const time = `${pad2(date.getHours())}-${pad2(date.getMinutes())}`;
  return `课堂录音 ${day} ${time}.${ext}`;
}
