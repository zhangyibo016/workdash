#!/usr/bin/env node
/**
 * services/ime-gateway/server.mjs — small REST gateway for the mobile/desktop
 * input method. It is deliberately NOT the dashboard: this process only serves
 * /api/ime/*, so exposing it through a tunnel never exposes WorkDash itself.
 *
 * Data path: read-only SELECTs against the gbrain Postgres (workdash_ro role).
 * No writes, no MCP, no LLM calls. FTS/prefix only, so a keystroke never waits
 * on an embedding provider.
 *
 * Start: node --env-file=.env services/ime-gateway/server.mjs
 */

import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

const PORT = Number(process.env.IME_PORT || 3006);
const HOST = process.env.IME_HOST || '127.0.0.1';
const API_KEY = String(process.env.IME_API_KEY || '').trim();
const DB_URL = String(process.env.GBRAIN_DATABASE_URL || '').trim();

const STARTED_AT = Date.now();
const MAX_LIMIT = 20;
const MAX_LEXICON_LIMIT = 2000;
const CACHE_TTL_MS = 60_000;
const LEXICON_TTL_MS = 5 * 60_000;
const CACHE_MAX = 800;
const MAX_BODY_BYTES = 4096;
const RATE_BURST = 40;
const RATE_PER_SEC = 20;

const ENTITY_TYPES = ['person', 'company', 'project', 'concept', 'lesson', 'task', 'note'];
const DEFAULT_LEXICON_TYPES = ['person', 'company', 'project', 'concept', 'task', 'note'].join(',');
const TYPE_RE = /^[a-z][a-z0-9_]{0,31}$/;

if (!API_KEY) {
  console.error('[ime] IME_API_KEY is required (add it to .env)');
  process.exit(1);
}
if (!DB_URL) {
  console.error('[ime] GBRAIN_DATABASE_URL is required');
  process.exit(1);
}

const dbUrl = new URL(DB_URL);
// The .env URL points at the compose hostname (gbrain-postgres:5432). On the
// host the same database is published on loopback:5434, so allow an override.
if (process.env.IME_DB_HOST) dbUrl.hostname = process.env.IME_DB_HOST;
if (process.env.IME_DB_PORT) dbUrl.port = process.env.IME_DB_PORT;

const pool = new Pool({
  connectionString: dbUrl.toString(),
  max: 4,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 2_000,
  statement_timeout: 800,
  query_timeout: 1_000,
});

pool.on('error', (error) => {
  console.error('[ime] postgres pool error:', error.message);
});

const SUGGEST_SQL = `
SELECT slug, title, type, updated_at
FROM pages
WHERE deleted_at IS NULL
  AND page_kind = 'markdown'
  AND title IS NOT NULL
  AND position(lower($1) in lower(title)) > 0
ORDER BY
  CASE WHEN position(lower($1) in lower(title)) = 1 THEN 0 ELSE 1 END,
  CASE WHEN type = ANY($3::text[]) THEN 0 ELSE 1 END,
  updated_at DESC
LIMIT $2`;

const LEXICON_SQL = `
SELECT title, slug, type, updated_at
FROM (
  SELECT DISTINCT ON (title) title, slug, type, updated_at
  FROM pages
  WHERE deleted_at IS NULL
    AND page_kind = 'markdown'
    AND title IS NOT NULL
    AND char_length(title) BETWEEN 1 AND 80
    AND ($1::text[] IS NULL OR type = ANY($1))
  ORDER BY title, updated_at DESC
) deduped
ORDER BY updated_at DESC
LIMIT $2`;

const cache = new Map();
const buckets = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value, ttl = CACHE_TTL_MS) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: Date.now() + ttl });
}

function rateLimited(ip) {
  const now = Date.now();
  const bucket = buckets.get(ip) || { tokens: RATE_BURST, at: now };
  bucket.tokens = Math.min(
    RATE_BURST,
    bucket.tokens + ((now - bucket.at) / 1000) * RATE_PER_SEC,
  );
  bucket.at = now;
  const allowed = bucket.tokens >= 1;
  if (allowed) bucket.tokens -= 1;
  buckets.set(ip, bucket);
  return !allowed;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type, x-ime-key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function fail(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } });
}

function authorized(req) {
  const header = String(req.headers.authorization || '');
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const provided = (match?.[1] || req.headers['x-ime-key'] || '').trim();
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseLimit(value, fallback, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, 1), max);
}

function parseTypes(value) {
  if (value == null || value === '') return null;
  const raw = String(value).trim();
  if (raw === 'all') return null;
  const types = raw
    .split(',')
    .map((t) => t.trim())
    .filter((t) => TYPE_RE.test(t));
  return types.length ? types : null;
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('body too large');
      error.code = 'body_too_large';
      throw error;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const error = new Error('invalid JSON');
    error.code = 'invalid_json';
    throw error;
  }
}

function cleanPrefix(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

/** Short form suitable for a candidate bar; the full title stays in `text`. */
function conciseTerm(value, max = 24) {
  let term = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  // Class/meeting pages often start with "2026-12-11 12:00 - ".
  term = term.replace(/^\d{4}-\d{2}-\d{2}(?:\s+\d{1,2}:\d{2})?\s*[-–—:]\s*/, '');
  for (const sep of [' · ', ' | ', '｜']) {
    const index = term.indexOf(sep);
    if (index > 0) term = term.slice(0, index).trim();
  }
  const stop = term.search(/[，,。；;]/);
  if (stop > 0) term = term.slice(0, stop).trim();
  if (term.length > max) {
    const head = term.slice(0, max);
    const space = head.lastIndexOf(' ');
    term = (space > max * 0.6 ? head.slice(0, space) : head).trim();
  }
  return term || String(value || '').trim();
}

async function suggest(query, limit) {
  const prefix = cleanPrefix(query);
  if (!prefix) return { prefix, candidates: [], cached: false };
  const key = `s:${prefix}:${limit}`;
  const hit = cacheGet(key);
  if (hit) return { ...hit, cached: true };

  const { rows } = await pool.query(SUGGEST_SQL, [prefix, limit, ENTITY_TYPES]);
  const value = {
    prefix,
    candidates: rows.map((row) => ({
      term: conciseTerm(row.title),
      text: String(row.title || '').slice(0, 120),
      slug: row.slug || null,
      type: row.type || null,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    })),
    cached: false,
  };
  cacheSet(key, value);
  return value;
}

async function lexicon(limit, types) {
  const key = `l:${limit}:${types ? types.join(',') : 'all'}`;
  const hit = cacheGet(key);
  if (hit) return { ...hit, cached: true };

  const { rows } = await pool.query(LEXICON_SQL, [types, limit]);
  const value = {
    terms: rows.map((row) => ({
      term: conciseTerm(row.title),
      text: String(row.title || '').slice(0, 80),
      slug: row.slug || null,
      type: row.type || null,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    })),
    count: rows.length,
    cached: false,
  };
  cacheSet(key, value, LEXICON_TTL_MS);
  return value;
}

async function health() {
  let db = false;
  let error = null;
  try {
    await pool.query('SELECT 1');
    db = true;
  } catch (err) {
    error = err.message;
  }
  return {
    ok: db,
    service: 'ime-gateway',
    db,
    ...(error ? { error } : {}),
    uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
  };
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const ip = req.socket.remoteAddress || 'unknown';
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  res.on('finish', () => {
    // Deliberately no query text: typing is private.
    console.log(`[ime] ${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`);
  });

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'authorization, content-type, x-ime-key',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return;
  }

  if (rateLimited(ip)) {
    fail(res, 429, 'rate_limited', 'Too many requests');
    return;
  }

  try {
    if (path === '/health' || path === '/api/ime/health') {
      const status = await health();
      sendJson(res, status.ok ? 200 : 503, status);
      return;
    }

    if (path === '/' || path === '/api/ime') {
      sendJson(res, 200, {
        ok: true,
        service: 'ime-gateway',
        endpoints: [
          'GET  /api/ime/health',
          'GET  /api/ime/suggest?q=前缀&limit=8',
          'POST /api/ime/suggest  {"q":"前缀","limit":8}',
          'GET  /api/ime/lexicon?limit=500&types=person,project',
        ],
      });
      return;
    }

    if (path !== '/api/ime/suggest' && path !== '/api/ime/lexicon') {
      fail(res, 404, 'not_found', 'Unknown endpoint');
      return;
    }

    if (!authorized(req)) {
      fail(res, 401, 'unauthorized', 'Missing or invalid IME API key');
      return;
    }

    if (path === '/api/ime/suggest') {
      let q = url.searchParams.get('q') || url.searchParams.get('prefix') || '';
      let limit = parseLimit(url.searchParams.get('limit'), 8, MAX_LIMIT);

      if (req.method === 'POST') {
        const body = await readBody(req);
        if (body.q != null || body.prefix != null) {
          q = body.q ?? body.prefix;
        }
        if (body.limit != null) limit = parseLimit(body.limit, 8, MAX_LIMIT);
      } else if (req.method !== 'GET') {
        fail(res, 405, 'method_not_allowed', 'Use GET or POST');
        return;
      }

      const result = await suggest(q, limit);
      sendJson(res, 200, {
        ok: true,
        q: result.prefix,
        mode: 'prefix',
        cached: result.cached,
        candidates: result.candidates,
        tookMs: Date.now() - started,
      });
      return;
    }

    if (req.method !== 'GET') {
      fail(res, 405, 'method_not_allowed', 'Use GET');
      return;
    }

    const limit = parseLimit(
      url.searchParams.get('limit'),
      500,
      MAX_LEXICON_LIMIT,
    );
    const types = parseTypes(url.searchParams.get('types') ?? DEFAULT_LEXICON_TYPES);
    const result = await lexicon(limit, types);
    sendJson(res, 200, {
      ok: true,
      cached: result.cached,
      count: result.count,
      terms: result.terms,
      tookMs: Date.now() - started,
    });
  } catch (error) {
    if (error?.code === 'body_too_large' || error?.code === 'invalid_json') {
      fail(res, 400, error.code, error.message);
      return;
    }
    if (error?.code === '57014') {
      fail(res, 503, 'query_timeout', 'Search timed out');
      return;
    }
    console.error('[ime] request failed:', error);
    fail(res, 503, 'unavailable', 'Search backend unavailable');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[ime] listening on http://${HOST}:${PORT}`);
  console.log(`[ime] gbrain db: ${dbUrl.hostname}:${dbUrl.port || 5432}${dbUrl.pathname}`);
});

async function shutdown(signal) {
  console.log(`[ime] ${signal}, shutting down`);
  server.close(async () => {
    try {
      await pool.end();
    } finally {
      process.exit(0);
    }
  });
  setTimeout(() => process.exit(1), 5_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
