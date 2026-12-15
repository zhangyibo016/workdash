/**
 * Browser REST helpers for Hermes dashboard endpoints under /hermes.
 */

/**
 * @typedef {{
 *   token: string,
 *   basePath: string,
 *   wsPath: string,
 *   authRequired: boolean,
 * }} HermesBootstrap
 */

/** @type {HermesBootstrap | null} */
let cachedBootstrap = null;

export async function fetchHermesBootstrap({ force = false } = {}) {
  if (cachedBootstrap && !force) return cachedBootstrap;
  const res = await fetch('/api/hermes/bootstrap', {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`Hermes bootstrap failed (${res.status}): ${text}`);
  }
  cachedBootstrap = await res.json();
  return cachedBootstrap;
}

export function clearHermesBootstrapCache() {
  cachedBootstrap = null;
}

/** @type {{ configured: boolean, token: string, basePath: string } | null} */

/**
 * @param {string} path
 * @param {RequestInit} [init]
 * @param {HermesBootstrap} [bootstrap]
 */
export async function hermesFetch(path, init = {}, bootstrap) {
  const auth = bootstrap || (await fetchHermesBootstrap());
  const base = auth.basePath.replace(/\/+$/, '');
  const url = path.startsWith('http')
    ? path
    : `${base}${path.startsWith('/') ? path : `/${path}`}`;
  const headers = new Headers(init.headers || {});
  if (auth.token) {
    headers.set('X-Hermes-Session-Token', auth.token);
  }
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  let res;
  try {
    res = await fetch(url, {
      ...init,
      headers,
      credentials: 'include',
    });
  } catch (error) {
    // fetch 的原生 TypeError 文案是浏览器自己起的（Safari「Load failed」、
    // Chrome「Failed to fetch」）——直接漏给用户既吓人又没信息量。
    throw new Error('网络请求失败：Hermes 网关暂时不可达（可能正忙），稍后重试');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`${res.status}: ${text}`);
  }
  if (res.status === 204) return null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return res.json();
  }
  return res;
}

/**
 * Append a `profile` query param when a non-default profile is targeted.
 * The runtime injects its own descriptor.profile into these transport calls;
 * higher-level callers never pass it (one runtime = one profile).
 * @param {URLSearchParams} qs
 * @param {string} [profile]
 */
function withProfile(qs, profile) {
  if (profile) qs.set('profile', profile);
  return qs;
}

function profileQuery(profile) {
  const qs = new URLSearchParams();
  withProfile(qs, profile);
  const s = qs.toString();
  return s ? `?${s}` : '';
}

export async function listSessions({
  limit = 40,
  offset = 0,
  order = 'recent',
  profile,
} = {}) {
  const qs = withProfile(
    new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      order,
    }),
    profile,
  );
  return hermesFetch(`/api/sessions?${qs}`);
}

export async function searchSessions(query, { profile } = {}) {
  const qs = withProfile(new URLSearchParams({ q: query }), profile);
  return hermesFetch(`/api/sessions/search?${qs}`);
}

/**
 * Session detail.
 *
 * Goes through WorkDash's own `/api/hermes/session/[id]` proxy instead of the
 * gateway directly: the raw row carries `tool_names` (all tool schemas, ~62KB)
 * and `system_prompt` (~23KB) that this client never reads, and every session
 * switch used to pay for them. The proxy keeps the payload at ~1KB while
 * leaving the freshness semantics unchanged (still a live read).
 */
export async function getSession(sessionId, { profile } = {}) {
  const suffix = profileQuery(profile);
  let res;
  try {
    res = await fetch(
      `/api/hermes/session/${encodeURIComponent(sessionId)}${suffix}`,
      { cache: 'no-store', credentials: 'same-origin' },
    );
  } catch {
    throw new Error('网络请求失败：Hermes 网关暂时不可达（可能正忙），稍后重试');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`${res.status}: ${text}`);
  }
  return res.json();
}

export async function getLatestDescendant(sessionId, { profile } = {}) {
  return hermesFetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/latest-descendant${profileQuery(profile)}`,
  );
}

export async function getSessionMessages(
  sessionId,
  { limit, offset = 0, profile } = {},
) {
  const qs = withProfile(
    new URLSearchParams({
      offset: String(offset),
      // 附件图片一律要 `[image]` 占位而不是 base64 data URI：会话里几张
      // 手机拍的照片就能把这份响应顶到几十 MB，HTTP 传输、JSON 解析、
      // IndexedDB 缓存三处全被拖垮。界面不靠 data URI 显示图（附件徽章
      // 走 message.attachments 的文件名），网关端就是为此加的投影开关。
      inline_images: 'false',
    }),
    profile,
  );
  if (limit != null) qs.set('limit', String(limit));
  return hermesFetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages?${qs}`,
  );
}

/**
 * Fetch a single message at a given offset to verify a cached boundary.
 * @param {string} sessionId
 * @param {number} offset
 * @param {{ profile?: string }} [opts]
 */
export async function getSessionMessagesProbe(sessionId, offset, opts = {}) {
  return getSessionMessages(sessionId, { offset, limit: 1, ...opts });
}

/**
 * Fetch one page of the tail of a transcript starting at the given offset.
 * @param {string} sessionId
 * @param {number} startOffset
 * @param {number} [limit]
 * @param {{ profile?: string }} [opts]
 */
export async function getSessionMessagesTail(
  sessionId,
  startOffset,
  limit = 500,
  opts = {},
) {
  return getSessionMessages(sessionId, { offset: startOffset, limit, ...opts });
}

/**
 * Session edits are revision-fenced on the dashboard: PATCH/DELETE must carry a
 * `request_id` + `expected_revision` (+ generation) or the backend refuses the
 * write as a legacy client (`client_upgrade_required`, 409). The fence is a
 * compare-and-swap: a session that changed between the snapshot and the write
 * (a running turn, another client) answers `revision_conflict`.
 *
 * @param {string} sessionId
 * @param {string} [profile]
 */
async function sessionMutationSnapshot(sessionId, profile) {
  let snapshot;
  try {
    snapshot = await hermesFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/mutation-snapshot${profileQuery(profile)}`,
    );
  } catch (error) {
    // An older dashboard has no snapshot route and still accepts unfenced
    // writes; only that missing route selects the legacy path.
    if (/^404\b/.test(String(error?.message || ''))) return null;
    throw error;
  }
  if (
    !snapshot ||
    typeof snapshot.exists !== 'boolean' ||
    !Number.isSafeInteger(snapshot.runtime_revision) ||
    snapshot.runtime_revision < 0
  ) {
    throw new Error('无法读取会话版本，请刷新页面后重试');
  }
  return snapshot;
}

/** A v4 UUID; `crypto.randomUUID` is missing in plain-HTTP non-secure contexts. */
export function randomUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function mutationIdentity(snapshot) {
  if (!snapshot?.exists) return null;
  if (
    !Number.isSafeInteger(snapshot.runtime_generation) ||
    snapshot.runtime_generation < 0
  ) {
    throw new Error('无法读取会话版本，请刷新页面后重试');
  }
  return {
    request_id: randomUuid(),
    expected_revision: snapshot.runtime_revision,
    expected_generation: snapshot.runtime_generation,
  };
}

/**
 * Run a fenced session write, re-reading the snapshot once when the revision
 * moved under us (e.g. the transcript was still settling).
 */
async function fencedSessionWrite(sessionId, profile, send) {
  for (let attempt = 0; ; attempt += 1) {
    const snapshot = await sessionMutationSnapshot(sessionId, profile);
    // Snapshot route missing on an older dashboard: keep the legacy write.
    if (snapshot === null) return send({});
    const identity = mutationIdentity(snapshot);
    if (identity === null) return send(null);
    try {
      return await send(identity);
    } catch (error) {
      const message = String(error?.message || '');
      if (attempt < 1 && /revision_conflict|stale_generation/.test(message)) {
        continue;
      }
      if (/session_busy/.test(message)) {
        throw new Error('会话正在回复中，先停止回复再删除或重命名');
      }
      throw error;
    }
  }
}

export async function renameSession(sessionId, patch, { profile } = {}) {
  return fencedSessionWrite(sessionId, profile, (identity) => {
    if (identity === null) {
      throw new Error('会话不存在，请刷新页面后重试');
    }
    return hermesFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}${profileQuery(profile)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...patch,
          ...(identity || {}),
          // The PATCH route reads the profile from the body, not the query.
          ...(profile ? { profile } : {}),
        }),
      },
    );
  });
}

export async function deleteSession(sessionId, { profile } = {}) {
  return fencedSessionWrite(sessionId, profile, (identity) => {
    if (identity === null) return { ok: true, already_absent: true };
    const qs = withProfile(new URLSearchParams(), profile);
    if (identity?.request_id) {
      qs.set('request_id', identity.request_id);
      qs.set('expected_revision', String(identity.expected_revision));
      qs.set('expected_generation', String(identity.expected_generation));
    }
    const suffix = qs.toString();
    return hermesFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}${suffix ? `?${suffix}` : ''}`,
      { method: 'DELETE' },
    );
  });
}

/**
 * Enumerate Hermes profiles via the dashboard REST (WS `profiles.list` twin).
 * @param {{ profile?: string }} [opts]
 */
export async function listProfiles(_opts = {}) {
  return hermesFetch('/api/profiles');
}

/**
 * The LLM tier registry (cheap / fast / balanced / …), each { tier, model,
 * baseUrl, source }. Drives the chat model picker.
 * @returns {Promise<Array<{ tier: string, model: string, baseUrl: string|null }>>}
 */
export async function fetchLlmTiers() {
  const res = await fetch('/api/llm-tiers', {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!res.ok) throw new Error(`tier list failed (${res.status})`);
  const data = await res.json();
  return Array.isArray(data?.tiers) ? data.tiers : [];
}

export async function getHermesStatus() {
  return hermesFetch('/api/status');
}

export async function listManagedFiles(path) {
  const qs = new URLSearchParams();
  if (path) qs.set('path', path);
  const suffix = qs.toString() ? `?${qs}` : '';
  return hermesFetch(`/api/files${suffix}`);
}

export async function readManagedFile(path) {
  const qs = new URLSearchParams({ path });
  return hermesFetch(`/api/files/read?${qs}`);
}

/**
 * Read a UTF-8 text file from the host filesystem via the dashboard spot
 * editor endpoint (`/api/fs/read-text`). Resolves null when the file does
 * not exist yet, so first-run callers can start with an empty document.
 * @param {string} path absolute host path
 * @returns {Promise<{text: string, binary: boolean, truncated: boolean}|null>}
 */
export async function fsReadText(path) {
  const qs = new URLSearchParams({ path });
  try {
    return await hermesFetch(`/api/fs/read-text?${qs}`);
  } catch (err) {
    if (String(err?.message || err).startsWith('404')) return null;
    throw err;
  }
}

/**
 * Overwrite (or create) a UTF-8 text file on the host filesystem via the
 * dashboard spot editor endpoint (`/api/fs/write-text`). The write is atomic
 * on the host (staged temp file + rename); the parent directory must already
 * exist.
 * @param {string} path absolute host path
 * @param {string} content
 * @param {{keepalive?: boolean}} [opts] `keepalive` lets an unload-flush
 *   write survive page teardown
 * @returns {Promise<{ok: boolean, path: string, byteSize: number}>}
 */
export function fsWriteText(path, content, opts = {}) {
  return hermesFetch('/api/fs/write-text', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, content }),
    keepalive: Boolean(opts.keepalive),
  });
}

/**
 * Build an authenticated download URL for managed files.
 * @param {string} path
 * @param {HermesBootstrap} [bootstrap]
 */
export async function managedFileDownloadUrl(path, bootstrap) {
  const auth = bootstrap || (await fetchHermesBootstrap());
  const base = auth.basePath.replace(/\/+$/, '');
  const qs = new URLSearchParams({
    path,
    token: auth.token,
  });
  return `${base}/api/files/download?${qs}`;
}
