/**
 * Small client for the local ASR/voiceprint sidecar.
 *
 * Meeting voiceprint extraction and the confirmation route must talk to the
 * same sidecar with the same base URL and the same form encoding, otherwise a
 * sample proposed by one path cannot be confirmed by the other.
 */

const BASE = String(
  process.env.MEETING_ASR_LOCAL_URL || 'http://local-asr:8000',
).replace(/\/$/, '');

export function sidecarUrl(path) {
  return `${BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

export async function postSidecarForm(path, fields = {}) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    body.set(key, String(value));
  }
  const response = await fetch(sidecarUrl(path), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    cache: 'no-store',
  });
  const raw = await response.text();
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = { detail: raw.slice(0, 400) };
  }
  if (!response.ok) {
    throw new Error(
      `sidecar ${path} HTTP ${response.status}: ${
        payload?.detail || raw.slice(0, 300)
      }`,
    );
  }
  return payload;
}
