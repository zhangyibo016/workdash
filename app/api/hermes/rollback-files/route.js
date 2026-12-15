import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { getHermesConfig } from '@/lib/hermes/config';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const DEFAULT_STORE_ROOT = path.join(
  os.homedir(),
  '.hermes',
  'workdash-file-rollback',
);
const MAX_RECORDS = 2000;
const MAX_RESTORE_BYTES = 1024 * 1024;

function storeRoot() {
  return String(
    process.env.HERMES_ROLLBACK_STORE_PATH || DEFAULT_STORE_ROOT,
  ).replace(/\/+$/, '');
}

function safeSession(value) {
  const clean = String(value || '')
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/^[._]+|[._]+$/g, '');
  return (clean || 'default').slice(0, 80);
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function dashboardFetch(config, path, init = {}) {
  const response = await fetch(`${config.dashboardUrl}${path}`, {
    ...init,
    cache: 'no-store',
    headers: {
      'X-Hermes-Session-Token': config.sessionToken,
      ...(init.headers || {}),
    },
  });
  return response;
}

async function dashboardJson(config, path, init) {
  const response = await dashboardFetch(config, path, init);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const detail =
      (data && (data.detail || data.error)) || text.slice(0, 300) || '';
    throw new Error(`dashboard ${path}: HTTP ${response.status} ${detail}`.trim());
  }
  return data;
}

/** Read one host file through the dashboard's text API. */
async function readHostText(config, path) {
  const response = await dashboardFetch(
    config,
    `/api/fs/read-text?path=${encodeURIComponent(path)}`,
  );
  if (response.status === 404) return { exists: false };
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 200);
    throw new Error(`read ${path}: HTTP ${response.status} ${detail}`.trim());
  }
  const data = await response.json();
  if (data?.binary) return { exists: true, binary: true };
  if (data?.truncated) return { exists: true, truncated: true };
  return {
    exists: true,
    text: typeof data?.text === 'string' ? data.text : '',
    byteSize: data?.byteSize,
  };
}

async function listHostDir(config, path) {
  const data = await dashboardJson(
    config,
    `/api/fs/list?path=${encodeURIComponent(path)}`,
  );
  return Array.isArray(data?.entries) ? data.entries : [];
}

async function writeHostText(config, path, content) {
  return dashboardJson(config, '/api/fs/write-text', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, content }),
  });
}

async function deleteHostFile(config, path) {
  return dashboardJson(config, '/api/files', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
}

/** Find the export directory for a session, falling back to a scan by id. */
async function findSessionDir(config, root, sessionIds) {
  const exportsRoot = `${root}/exports`;
  const wanted = new Set(sessionIds.filter(Boolean).map(String));
  const direct = `${exportsRoot}/${safeSession(sessionIds[0])}`;
  const directMeta = await readHostText(config, `${direct}/session.json`);
  if (directMeta.exists && !directMeta.binary && directMeta.text) {
    try {
      const parsed = JSON.parse(directMeta.text);
      if (wanted.has(String(parsed.session_id || '')) ||
          wanted.has(String(parsed.task_id || ''))) {
        return direct;
      }
    } catch {
      // Fall through to the scan.
    }
  }

  let entries = [];
  try {
    entries = await listHostDir(config, exportsRoot);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry?.isDirectory) continue;
    const meta = await readHostText(config, `${entry.path}/session.json`);
    if (!meta.exists || meta.binary || !meta.text) continue;
    try {
      const parsed = JSON.parse(meta.text);
      if (wanted.has(String(parsed.session_id || '')) ||
          wanted.has(String(parsed.task_id || ''))) {
        return entry.path;
      }
    } catch {
      // Ignore a torn or foreign file and keep scanning.
    }
  }
  return null;
}

async function readSessionRecords(config, dir) {
  const entries = await listHostDir(config, dir);
  const files = entries
    .filter(
      (entry) =>
        entry &&
        !entry.isDirectory &&
        typeof entry.name === 'string' &&
        entry.name.endsWith('.json') &&
        entry.name !== 'session.json',
    )
    .slice(0, MAX_RECORDS);
  const records = [];
  for (const entry of files) {
    const file = await readHostText(config, entry.path);
    if (!file.exists || file.binary || !file.text) continue;
    try {
      const parsed = JSON.parse(file.text);
      if (parsed && typeof parsed.path === 'string') records.push(parsed);
    } catch {
      // A half-written export is skipped; the next tool call rewrites it.
    }
  }
  return records;
}

function groupByPath(records) {
  const groups = new Map();
  for (const record of records) {
    const key = String(record.path);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  for (const rows of groups.values()) {
    rows.sort((a, b) => Number(a.ts) - Number(b.ts));
  }
  return groups;
}

/**
 * Restore the pre-turn content of every path the agent wrote at or after
 * `since`. Verification is fail-closed: a file whose current bytes are not
 * the ones the agent left behind (the user edited it afterwards) is skipped.
 */
export async function POST(request) {
  const config = getHermesConfig();
  if (!config.configured) {
    return NextResponse.json(
      { ok: false, error: 'HERMES_DASHBOARD_SESSION_TOKEN is not configured' },
      { status: 503 },
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 });
  }

  const since = Number(body?.since);
  if (!Number.isFinite(since) || since <= 0) {
    return NextResponse.json(
      { ok: false, error: 'since (epoch seconds) is required' },
      { status: 400 },
    );
  }
  const sessionIds = [body?.sessionId, body?.storedSessionId]
    .map((value) => (value == null ? '' : String(value).trim()))
    .filter(Boolean);
  if (sessionIds.length === 0) {
    return NextResponse.json(
      { ok: false, error: 'sessionId is required' },
      { status: 400 },
    );
  }

  const root = storeRoot();
  const counts = { restored: 0, deleted: 0, skipped: 0, errors: 0 };
  const restored = [];
  const deleted = [];
  const skipped = [];
  const errors = [];

  try {
    const dir = await findSessionDir(config, root, sessionIds);
    if (!dir) {
      return NextResponse.json({
        ok: true,
        counts,
        restored,
        deleted,
        skipped,
        errors,
        scanned: 0,
      });
    }

    const all = await readSessionRecords(config, dir);
    const records = all.filter(
      (record) => Number(record.ts) >= since - 0.001 && record.path,
    );
    const groups = groupByPath(records);

    for (const [path, rows] of groups) {
      const first = rows[0];
      const last = rows[rows.length - 1];
      try {
        // The earliest record is the only true pre-turn image. If it could not
        // be snapshotted (too large, binary, directory), a later record's
        // "before" is mid-turn state and must not be used as the turn start.
        if (first.skip_reason) {
          skipped.push({ path, reason: first.skip_reason });
          continue;
        }
        if (last.post_exists === null || last.post_exists === undefined) {
          skipped.push({ path, reason: 'unknown_post_state' });
          continue;
        }

        const current = await readHostText(config, path);
        if (last.post_exists) {
          if (!current.exists) {
            skipped.push({ path, reason: 'missing_after_turn' });
            continue;
          }
          if (current.binary || current.truncated) {
            skipped.push({ path, reason: 'cannot_verify_current' });
            continue;
          }
          const postHash = String(last.post_sha256 || '');
          if (!/^[a-f0-9]{64}$/i.test(postHash)) {
            skipped.push({ path, reason: 'no_post_hash' });
            continue;
          }
          if (sha256(current.text) !== postHash.toLowerCase()) {
            skipped.push({ path, reason: 'changed_after_turn' });
            continue;
          }
          if (!first.existed) {
            await deleteHostFile(config, path);
            counts.deleted += 1;
            deleted.push(path);
            continue;
          }
          if (first.binary) {
            skipped.push({ path, reason: 'binary_file' });
            continue;
          }
          if (!first.snapshot) {
            skipped.push({ path, reason: 'no_text_snapshot' });
            continue;
          }
          if (Number(first.size) > MAX_RESTORE_BYTES) {
            skipped.push({ path, reason: 'snapshot_too_large' });
            continue;
          }
          const snapshot = await readHostText(
            config,
            `${dir}/${first.snapshot}`,
          );
          if (!snapshot.exists || snapshot.binary || snapshot.truncated) {
            skipped.push({ path, reason: 'snapshot_unreadable' });
            continue;
          }
          await writeHostText(config, path, snapshot.text);
          counts.restored += 1;
          restored.push(path);
          continue;
        }

        // The agent deleted the file during the turn: undo the deletion when
        // the user has not recreated it since.
        if (current.exists) {
          skipped.push({ path, reason: 'recreated_after_turn' });
          continue;
        }
        if (!first.existed) {
          skipped.push({ path, reason: 'no_net_change' });
          continue;
        }
        if (first.binary) {
          skipped.push({ path, reason: 'binary_file' });
          continue;
        }
        if (!first.snapshot) {
          skipped.push({ path, reason: 'no_text_snapshot' });
          continue;
        }
        if (Number(first.size) > MAX_RESTORE_BYTES) {
          skipped.push({ path, reason: 'snapshot_too_large' });
          continue;
        }
        const snapshot = await readHostText(
          config,
          `${dir}/${first.snapshot}`,
        );
        if (!snapshot.exists || snapshot.binary || snapshot.truncated) {
          skipped.push({ path, reason: 'snapshot_unreadable' });
          continue;
        }
        await writeHostText(config, path, snapshot.text);
        counts.restored += 1;
        restored.push(path);
      } catch (error) {
        counts.errors += 1;
        errors.push({ path, error: errorMessage(error) });
      }
    }

    return NextResponse.json({
      ok: true,
      counts,
      restored,
      deleted,
      skipped,
      errors,
      scanned: records.length,
    });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: errorMessage(error) },
      { status: 500 },
    );
  }
}