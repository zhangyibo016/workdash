/**
 * Ask the app server to restore files the agent wrote during a rewound turn.
 *
 * The dashboard `/api/ws` serves the legacy TUI surface, so the gateway plugin
 * RPC namespace is not reachable from it. The plugin mirrors each tool call to
 * JSON + text snapshots under the Hermes home; the app server reads that
 * mirror through the dashboard's authenticated file API and restores with the
 * same API, so no host paths need to be mounted into the web container.
 *
 * @param {{
 *   sessionId: string,
 *   storedSessionId?: string,
 *   since: number,
 * }} input
 * @returns {Promise<{
 *   ok: boolean,
 *   counts: {restored:number, deleted:number, skipped:number, errors:number},
 *   restored: string[],
 *   deleted: string[],
 *   skipped: Array<{path:string, reason:string}>,
 *   errors: Array<{path:string, error:string}>,
 * }>}
 */
export async function requestFileRollback({
  sessionId,
  storedSessionId,
  since,
}) {
  const response = await fetch('/api/hermes/rollback-files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify({ sessionId, storedSessionId, since }),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || !payload?.ok) {
    const message =
      payload?.error || `文件恢复请求失败（HTTP ${response.status}）`;
    throw new Error(message);
  }
  return payload;
}