#!/usr/bin/env node
/**
 * Housekeeping for everything WorkDash makes grow without bound.
 *
 * Three kinds of growth, deliberately handled differently:
 *
 *  1. Hermes sessions. Every question on an assignment page creates one, so this
 *     is the only truly unbounded one. We delete ONLY `source=personaldash`
 *     (WorkDash-created) sessions, and only when they are both older than
 *     RETENTION_DAYS and outside the newest KEEP_RECENT. Sessions from the
 *     Hermes desktop app (`source=desktop`) are the user's own work and are
 *     never touched.
 *
 *  2. Log files. Truncated in place when they pass MAX_LOG_BYTES, keeping the
 *     newest TAIL_BYTES so the most recent failures stay readable. Rotation by
 *     renaming would leave the originals open, and the running daemons append
 *     to their own path forever.
 *
 *  3. The Next build cache. Pure build-time acceleration — deleting it only
 *     makes the next deploy slower, so it is dropped whole once it gets big.
 *
 * Run with --dry-run to report what would go without touching anything.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const HOME = os.homedir();
const WORKDASH = path.join(HOME, 'workdash');
const HERMES_BASE = 'http://127.0.0.1:3003/hermes';
const YUNGU_DATA = path.join(HOME, 'yungu-data');

const RETENTION_DAYS = 30;
// The sessions endpoint rejects limit>100 and ignores `page`, so only the newest
// 100 are ever visible. Keeping 80 leaves headroom under that ceiling: each run
// deletes down towards the cap, which pulls older rows back into view, so the
// cleanup still converges even when the backlog is far larger than one page.
const KEEP_RECENT = 80;
const PAGE_LIMIT = 100;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const TAIL_BYTES = 1024 * 1024;
const MAX_NEXT_CACHE_MB = 512;

const DRY_RUN = process.argv.includes('--dry-run');
const logPath = path.join(YUNGU_DATA, 'cleanup.log');
// Non-zero when any stage failed, so launchd and cron surface it. This script
// previously always exited 0, so a failing stage was indistinguishable from a
// successful run unless you happened to read cleanup.log.
let failures = 0;

function log(message) {
  const line = `[${new Date().toISOString()}]${DRY_RUN ? ' [dry-run]' : ''} ${message}`;
  try {
    fs.mkdirSync(YUNGU_DATA, { recursive: true });
    fs.appendFileSync(logPath, `${line}\n`);
  } catch {}
  console.log(line);
}

function token() {
  const env = fs.readFileSync(path.join(WORKDASH, '.env'), 'utf8');
  const match = env.match(/^HERMES_DASHBOARD_SESSION_TOKEN=(.+)$/m);
  if (!match) throw new Error('HERMES_DASHBOARD_SESSION_TOKEN not found in .env');
  return match[1].trim();
}

async function hermes(pathname, init = {}) {
  const res = await fetch(`${HERMES_BASE}${pathname}`, {
    ...init,
    headers: { Authorization: `Bearer ${token()}`, ...(init.headers || {}) },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`${init.method || 'GET'} ${pathname} -> HTTP ${res.status}`);
  return res.json();
}

/**
 * Only the newest PAGE_LIMIT sessions are reachable — the endpoint 422s above
 * 100 and silently ignores `page`. It sorts newest-first and reports the true
 * `total`, so a total above what we received just means the remainder is older
 * and will surface on a later run.
 */
async function allSessions() {
  const body = await hermes(`/api/sessions?limit=${PAGE_LIMIT}`);
  const list = body.sessions || [];
  if (typeof body.total === 'number' && body.total > list.length) {
    log(
      `  注意: 远端共 ${body.total} 条，本次仅可见最新 ${list.length} 条，` +
        `更早的 ${body.total - list.length} 条将在后续轮次被清理`,
    );
  }
  return list;
}

async function pruneSessions() {
  const sessions = await allSessions();
  const mine = sessions.filter((s) => s.source === 'personaldash' && !s.pinned);
  const cutoff = Date.now() - RETENTION_DAYS * 86400_000;

  const byAge = [...mine].sort((a, b) => (b.started_at || 0) - (a.started_at || 0));
  const doomed = new Set();

  // Too many, regardless of age: drop the oldest beyond the cap.
  for (const s of byAge.slice(KEEP_RECENT)) doomed.add(s.id);
  // Old enough: drop even if we are under the cap, but only outside the newest
  // KEEP_RECENT so a burst of same-day work is never touched.
  const keepIds = new Set(byAge.slice(0, KEEP_RECENT).map((s) => s.id));
  for (const s of byAge) {
    const stamp = s.started_at || 0;
    if (stamp > 0 && stamp < cutoff && !keepIds.has(s.id)) doomed.add(s.id);
  }

  const pinned = sessions.filter((s) => s.pinned).length;
  const keptDesktop = sessions.filter((s) => s.source !== 'personaldash').length;
  log(
    `会话: 共 ${sessions.length} 条（app 自有 ${keptDesktop} 条不动` +
      `${pinned ? `，置顶 ${pinned} 条不动` : ''}），` +
      `WorkDash ${mine.length} 条 -> 删除 ${doomed.size} 条` +
      `（>${RETENTION_DAYS}天 或 超出最近 ${KEEP_RECENT} 条）`,
  );
  if (!doomed.size) return 0;
  log(`  待删 id: ${[...doomed].join(', ')}`);

  let removed = 0;
  for (const id of doomed) {
    if (DRY_RUN) {
      removed += 1;
      continue;
    }
    try {
      await hermes(`/api/sessions/${id}`, { method: 'DELETE' });
      removed += 1;
  } catch (error) {
    log(`  删除失败 ${id}: ${error.message}`);
    failures += 1;
  }
  }
  return removed;
}

function trimLog(file) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return 0;
  }
  if (size <= MAX_LOG_BYTES) return 0;
  if (DRY_RUN) {
    log(`  将截断 ${file} (${(size / 1048576).toFixed(1)}MB -> 1MB)`);
    return size - TAIL_BYTES;
  }
  try {
    const fd = fs.openSync(file, 'r');
    const keep = Buffer.alloc(TAIL_BYTES);
    fs.readSync(fd, keep, 0, TAIL_BYTES, size - TAIL_BYTES);
    fs.closeSync(fd);
    // Keep the tail on its own first line so we never leave half a JSON record
    // at the top pretending to be a complete entry.
    const firstBreak = keep.indexOf(0x0a);
    const body = firstBreak >= 0 ? keep.subarray(firstBreak + 1) : keep;
    fs.writeFileSync(file, `[log truncated by cleanup at ${new Date().toISOString()}]\n`);
    fs.appendFileSync(file, body);
    log(`  已截断 ${file} (${(size / 1048576).toFixed(1)}MB -> 1MB)`);
    return size - TAIL_BYTES;
  } catch (error) {
    log(`  截断失败 ${file}: ${error.message}`);
    return 0;
  }
}

function trimLogs() {
  const targets = [
    ...['agent.log', 'errors.log', 'desktop.log', 'gui.log', 'mcp-stderr.log'].map((n) =>
      path.join(HOME, '.hermes', 'logs', n),
    ),
    // hermes-proxy runs as a separate process and appends to its own log;
    // if it is never truncated, deploys that log enough tail to be useful can
    // still grow to several hundred MB (e.g. hermes-proxy.log already at ~24KB
    // but unbounded in theory, and here explicitly missing).
    path.join(WORKDASH, 'hermes-proxy.log'),
    path.join(YUNGU_DATA, 'collector.log'),
    path.join(YUNGU_DATA, 'collector.out.log'),
    path.join(YUNGU_DATA, 'collector.err.log'),
    // These two are the stdout/stderr of this cleanup process itself, written
    // by launchd via StandardOutPath/StandardErrorPath. If never truncated they
    // grow at 1 line per day (negligible) but they were omitted entirely.
    path.join(YUNGU_DATA, 'cleanup.out.log'),
    path.join(YUNGU_DATA, 'cleanup.err.log'),
    path.join(YUNGU_DATA, 'cleanup.log'),
    path.join(WORKDASH, 'workdash.log'),
  ];
  let freed = 0;
  for (const file of targets) freed += trimLog(file);
  return freed;
}

function dirSizeMB(dir) {
  let total = 0;
  const walk = (d) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else {
        try {
          total += fs.statSync(full).size;
        } catch {}
      }
    }
  };
  walk(dir);
  return total / 1048576;
}

function pruneNextCache() {
  const cache = path.join(WORKDASH, '.next', 'cache');
  const mb = dirSizeMB(cache);
  if (mb <= MAX_NEXT_CACHE_MB) return 0;
  if (DRY_RUN) {
    log(`  将删除 ${cache} (${mb.toFixed(0)}MB > ${MAX_NEXT_CACHE_MB}MB)`);
    return mb;
  }
  try {
    fs.rmSync(cache, { recursive: true, force: true });
    log(`  已删除 ${cache} (${mb.toFixed(0)}MB，仅影响下次构建速度)`);
    return mb;
  } catch (error) {
    log(`  删除失败 ${cache}: ${error.message}`);
    failures += 1;
    return 0;
  }
}

/**
 *  4. The database. A few tables are append-only with no reader and no
 *     retention of their own, so they only ever grow.
 */

/**
 * Retention windows, in days. A table set to `null` is left alone entirely.
 *
 * `task_events` is written on every task field change but read nowhere in the
 * codebase, so the two indexes on it (task_id, created_at) are pure write
 * amplification; 7 days keeps a useful "what changed recently" window at a cost
 * of ~7 days of writes.
 */
const DB_RETENTION_DAYS = {
  task_events: 7,
};

function databaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const env = fs.readFileSync(path.join(WORKDASH, '.env'), 'utf8');
    const match = env.match(/^DATABASE_URL=(.+)$/m);
    if (match) return match[1].trim();
  } catch {
    /* fall through */
  }
  return null;
}

/**
 * Delete expired rows from the append-only tables listed in DB_RETENTION_DAYS.
 *
 * One batched DELETE per table, safe to run concurrently with the app. Every
 * statement filters on `created_at`, which is indexed on task_events, so this is
 * an index range scan rather than a sequential scan.
 */
async function pruneDatabase() {
  const url = databaseUrl();
  if (!url) {
    log('数据库清理跳过: 未找到 DATABASE_URL');
    return 0;
  }

  const entries = Object.entries(DB_RETENTION_DAYS).filter(([, days]) => days != null);
  if (!entries.length) return 0;

  let Pool;
  try {
    ({ Pool } = require('pg'));
  } catch (error) {
    log(`数据库清理跳过: 无法加载 pg (${error.message})`);
    return 0;
  }

  const pool = new Pool({ connectionString: url, max: 1 });
  let total = 0;
  try {
    for (const [table, days] of entries) {
      if (DRY_RUN) {
        const { rows } = await pool.query(
          `SELECT count(*)::int AS n FROM ${table} WHERE created_at < now() - ($1 || ' days')::interval`,
          [String(days)],
        );
        const n = rows[0]?.n ?? 0;
        log(`  将删除 ${table} 中 ${days} 天前的 ${n} 行`);
        total += n;
        continue;
      }
      const { rowCount } = await pool.query(
        `DELETE FROM ${table} WHERE created_at < now() - ($1 || ' days')::interval`,
        [String(days)],
      );
      if (rowCount) log(`  已删除 ${table} 中 ${rowCount} 行 (>${days}天)`);
      total += rowCount || 0;
    }
  } catch (error) {
    log(`数据库清理失败: ${error.message}`);
    failures += 1;
  } finally {
    await pool.end().catch(() => {});
  }
  return total;
}

const started = Date.now();
let sessions = 0;
let mb = 0;
try {
  sessions = await pruneSessions();
} catch (error) {
  log(`会话清理跳过: ${error.message}`);
  failures += 1;
}
const logFreed = trimLogs() / 1048576;
mb = pruneNextCache();
const dbRows = await pruneDatabase();
log(
  `完成: 会话 ${sessions} 条，日志 ${logFreed.toFixed(1)}MB，构建缓存 ${mb.toFixed(0)}MB，` +
    `数据库 ${dbRows} 行，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s` +
    `${failures ? `，失败 ${failures} 项` : ''}`,
);
if (failures) {
  process.exitCode = 1;
}
