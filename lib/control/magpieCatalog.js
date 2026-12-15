/**
 * lib/control/magpieCatalog.js — server-side Magpie catalog + status readers.
 *
 * The control console only needs read-only gateway information: which models
 * exist, which auto-routing aliases are available, and today's usage. Provider
 * and gateway-key management stays in Magpie's own UI (/magpie).
 *
 * Results are cached briefly because /v1/models can take a second or two and
 * the console polls status while it is open.
 */

import http from 'node:http';
import https from 'node:https';

import { magpieBaseUrl, magpieFetch } from '@/lib/magpie';
import { getSetting } from '@/lib/settings/resolve';

const CATALOG_TTL_MS = 30_000;
const STATUS_TTL_MS = 30_000;
const FX_TTL_MS = 10 * 60_000;
const DEFAULT_WEB_URL = 'http://127.0.0.1:3430';

let catalogCache = { at: 0, data: null, promise: null };
let statusCache = { at: 0, data: null, promise: null };
let fxCache = { at: 0, data: null };

function nowIso() {
  return new Date().toISOString();
}

/** Tiny GET for Magpie's web UI (different port from the gateway). */
function webGet(url, headers = {}) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      resolve({ status: 0, headers: {}, text: '' });
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers,
        timeout: 5000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers || {},
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ status: 0, headers: {}, text: '' }));
    req.end();
  });
}

/**
 * The web UI (port 3430 by default) is local to the gateway. The configured
 * magpie.webUrl may be a public, OAuth-protected path for the browser, so do
 * not reuse it for server-to-server token exchange.
 */
async function magpieWebBase() {
  const direct = String(process.env.MAGPIE_WEB_INTERNAL_URL || '').trim();
  if (direct) return direct.replace(/\/+$/, '');
  try {
    const gateway = new URL(await magpieBaseUrl());
    gateway.protocol = 'http:';
    gateway.port = '3430';
    gateway.pathname = '';
    gateway.search = '';
    gateway.hash = '';
    return gateway.origin;
  } catch {
    return DEFAULT_WEB_URL;
  }
}

/**
 * Magpie stores/display currency + its CNY-per-USD rate on the web UI side.
 * The gateway usage API always reports USD, so convert only for display.
 * Returns { currency, rate, at, stale }; never throws.
 */
export async function getMagpieFx() {
  const now = Date.now();
  if (fxCache.data && now - fxCache.at < FX_TTL_MS) return fxCache.data;

  const [base, configuredKey] = await Promise.all([
    magpieWebBase(),
    getSetting('magpie.webKey'),
  ]);
  const key = String(configuredKey || '').trim();
  let settings = null;
  if (base) {
    const headers = { Accept: 'application/json' };
    const signInUrl = key
      ? `${base}/api/settings?k=${encodeURIComponent(key)}`
      : `${base}/api/settings`;
    let res = await webGet(signInUrl, headers);
    if (res.status >= 300 && res.status < 400 && res.headers['set-cookie']) {
      const cookie = [].concat(res.headers['set-cookie'] || [])
        .map((value) => String(value).split(';')[0])
        .join('; ');
      res = await webGet(`${base}/api/settings`, { ...headers, Cookie: cookie });
    }
    if (res.status === 200 && res.text) {
      try {
        settings = JSON.parse(res.text);
      } catch {
        settings = null;
      }
    }
  }

  const envRate = Number(process.env.MAGPIE_FX_RATE) || 0;
  const rate = Number(settings?.fx?.rate) || envRate;
  const data = {
    currency: String(settings?.currency || (rate ? 'cny' : 'usd')).toLowerCase(),
    rate: Number.isFinite(rate) && rate > 0 ? rate : 0,
    at: String(settings?.fx?.at || ''),
    stale: Boolean(settings?.fx?.stale),
  };
  fxCache = { at: now, data };
  return data;
}

function aliasOf(name) {
  const raw = String(name || '').trim().toLowerCase();
  if (!raw || raw === 'auto') return '';
  return 'auto/' + raw.replace(/\s+/g, '-');
}

function modelKind(model) {
  const id = String(model?.id || '').toLowerCase();
  const modalities = model?.modalities?.input || [];
  if (id.includes('rerank')) return 'rerank';
  if (id.includes('embedding')) return 'embedding';
  // Local audio providers are registered in Magpie too, but they are not
  // chat models: keep them out of the role dropdowns.
  if (id.startsWith('local-asr/') || id.includes('sensevoice')) return 'asr';
  if (id.startsWith('local-tts/') || id.includes('piper-')) return 'tts';
  if (modalities.includes('image') || modalities.includes('pdf')) return 'vision';
  return 'chat';
}

function compactModel(model) {
  return {
    id: String(model?.id || ''),
    name: String(model?.display_name || model?.name || model?.id || ''),
    provider: String(model?.owned_by || model?.provider || ''),
    providerName: String(model?.providerName || ''),
    context: Number(model?.context_length || model?.context || 0) || 0,
    modalities: model?.modalities || null,
    kind: modelKind(model),
    pricing: model?.pricing || null,
  };
}

async function buildCatalog() {
  const started = Date.now();
  const hello = await magpieFetch('/api/hello', { timeout: 5000 });
  const [modelsRes, groupsRes] = await Promise.all([
    magpieFetch('/v1/models', { timeout: 15000 }),
    magpieFetch('/v1/magpie/admin/routing-groups', { timeout: 15000 }),
  ]);

  const directRaw = Array.isArray(modelsRes.data?.data)
    ? modelsRes.data.data
    : Array.isArray(groupsRes.data?.models)
      ? groupsRes.data.models
      : [];
  const direct = directRaw
    .map(compactModel)
    .filter((m) => m.id)
    .sort((a, b) => a.id.localeCompare(b.id));

  // The admin routing-groups endpoint may be unavailable (no admin key in this
  // process, or an older Magpie). Derive auto/<model> aliases from the model
  // catalog first, then merge the richer names map when it is available.
  const aliasMap = new Map();
  for (const m of direct) {
    // Audio / embedding / rerank models are not chat aliases. Leaving them in
    // makes the meeting-summary picker look like it also selects ASR/TTS.
    if (m.kind !== 'chat' && m.kind !== 'vision') continue;
    const slug = String(m.id).split('/').pop() || '';
    if (!slug || slug === 'auto') continue;
    const id = 'auto/' + slug;
    const prev = aliasMap.get(id);
    aliasMap.set(id, {
      id,
      name: m.name || slug,
      kind: m.kind,
      count: (prev?.count || 0) + 1,
    });
  }
  const names = groupsRes.data?.names && typeof groupsRes.data.names === 'object'
    ? groupsRes.data.names
    : {};
  for (const [name, meta] of Object.entries(names)) {
    const id = aliasOf(name);
    if (!id) continue;
    if (/embedding|rerank|piper|sensevoice|(^|[/_-])asr($|[/_-])|(^|[/_-])tts($|[/_-])/i.test(id)) {
      continue;
    }
    const count = Number(meta?.models || 0) || 0;
    if (count <= 0) continue;
    aliasMap.set(id, { id, name, kind: 'chat', count });
  }
  const aliases = [...aliasMap.values()].sort((a, b) => a.id.localeCompare(b.id));

  const groups = Array.isArray(groupsRes.data?.groups)
    ? groupsRes.data.groups
    : [];

  return {
    ok: true,
    checked_at: nowIso(),
    latency_ms: Date.now() - started,
    base_url: await magpieBaseUrl(),
    online: Boolean(hello.ok),
    version: String(hello.data?.version || ''),
    direct,
    aliases,
    groups,
    embeddings: direct.filter((m) => m.kind === 'embedding'),
    reranks: direct.filter((m) => m.kind === 'rerank'),
    errors: [
      hello.ok ? '' : `Magpie 无响应：${hello.status || '不可达'}`,
      modelsRes.ok ? '' : `模型目录读取失败：${modelsRes.status}`,
    ].filter(Boolean),
    warnings: [
      groupsRes.ok ? '' : `路由组详情未读取（${groupsRes.status}），已从模型目录推导别名`,
    ].filter(Boolean),
  };
}

/** Read the Magpie catalog. Never throws; returns an offline-shaped object. */
export async function getCatalog({ force = false } = {}) {
  const now = Date.now();
  if (!force && catalogCache.data && now - catalogCache.at < CATALOG_TTL_MS) {
    return catalogCache.data;
  }
  if (!force && catalogCache.promise) return catalogCache.promise;

  catalogCache.promise = buildCatalog()
    .catch((error) => ({
      ok: false,
      checked_at: nowIso(),
      latency_ms: 0,
      base_url: '',
      online: false,
      version: '',
      direct: [],
      aliases: [],
      groups: [],
      embeddings: [],
      reranks: [],
      errors: [String(error?.message || error)],
      warnings: [],
    }))
    .then((data) => {
      catalogCache = { at: Date.now(), data, promise: null };
      return data;
    });
  return catalogCache.promise;
}

function compactUsage(data) {
  if (!data || typeof data !== 'object') return null;
  return {
    period: data.period || '',
    since: data.since || '',
    calls: Number(data.calls || 0),
    errors: Number(data.errors || 0),
    retried: Number(data.retried || 0),
    canceled: Number(data.canceled || 0),
    input: Number(data.input || 0),
    output: Number(data.output || 0),
    cache_read: Number(data.cache_read || 0),
    cost: Number(data.cost || 0),
    models: Array.isArray(data.models)
      ? data.models.slice(0, 12).map((m) => ({
          id: m.id || '',
          name: m.name || m.model || m.id || '',
          calls: Number(m.calls || 0),
          errors: Number(m.errors || 0),
          cost: Number(m.cost || 0),
        }))
      : [],
    callerKeys: Array.isArray(data.callerKeys)
      ? data.callerKeys.map((k) => ({
          id: k.id || '',
          name: k.callerKeyName || k.name || '',
          calls: Number(k.calls || 0),
          errors: Number(k.errors || 0),
          cost: Number(k.cost || 0),
        }))
      : [],
  };
}

async function buildStatus() {
  const started = Date.now();
  const [catalog, fx, usageRes] = await Promise.all([
    getCatalog(),
    getMagpieFx(),
    magpieFetch('/v1/magpie/usage?period=today', { timeout: 10000 }),
  ]);
  return {
    ok: true,
    checked_at: nowIso(),
    latency_ms: Date.now() - started,
    gateway: {
      online: Boolean(catalog.online),
      version: catalog.version || '',
      base_url: catalog.base_url || '',
      models: catalog.direct.length,
      aliases: catalog.aliases.length,
      errors: catalog.errors || [],
      warnings: catalog.warnings || [],
    },
    usage: compactUsage(usageRes.ok ? usageRes.data : null),
    fx,
    usage_error: usageRes.ok ? '' : `用量读取失败：${usageRes.status}`,
  };
}

/** Read gateway + usage status. Never throws. */
export async function getGatewayStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && statusCache.data && now - statusCache.at < STATUS_TTL_MS) {
    return statusCache.data;
  }
  if (!force && statusCache.promise) return statusCache.promise;

  statusCache.promise = buildStatus()
    .catch((error) => ({
      ok: false,
      checked_at: nowIso(),
      latency_ms: 0,
      gateway: {
        online: false,
        version: '',
        base_url: '',
        models: 0,
        aliases: 0,
        errors: [String(error?.message || error)],
      },
      usage: null,
      fx: { currency: 'usd', rate: 0, at: '', stale: true },
      usage_error: String(error?.message || error),
    }))
    .then((data) => {
      statusCache = { at: Date.now(), data, promise: null };
      return data;
    });
  return statusCache.promise;
}