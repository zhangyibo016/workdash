/**
 * lib/magpie.js — server-side client for the local magpie gateway.
 *
 * The gateway speaks OpenAI/Anthropic on <base>/v1 and its own management API
 * on <base>/v1/magpie/... . Only the server ever talks to it: the admin key is
 * a write-only setting, and magpie refuses browser-shaped requests (any Origin
 * or Sec-Fetch-* header), so every call goes through /api/magpie/*.
 *
 * Requests go through node:http(s) rather than fetch on purpose: undici always
 * adds `sec-fetch-mode: cors` and `accept-language: *`, and the fetch spec
 * forbids removing Sec-* headers, so a fetch-based client can never reach
 * /v1/magpie/admin/* (magpie answers 403 admin_browser_refused).
 */

import http from 'node:http';
import https from 'node:https';

import { getSetting } from '@/lib/settings/resolve';

const DEFAULT_BASE_URL = 'http://127.0.0.1:3425';
const DEFAULT_TIMEOUT_MS = 20000;

function normalizeBaseUrl(value) {
  const raw = String(value || '')
    .trim()
    .replace(/\/+$/, '');
  return raw || DEFAULT_BASE_URL;
}

export async function magpieBaseUrl() {
  return normalizeBaseUrl(await getSetting('magpie.baseUrl'));
}

/** Raw HTTP request with exactly the headers we name — no fetch defaults. */
function rawRequest(url, { method = 'GET', headers = {}, body, timeout }) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      resolve({
        ok: false,
        status: 0,
        data: { error: { message: `magpie 地址无效：${url}` } },
      });
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const payload =
      body === undefined
        ? null
        : typeof body === 'string'
          ? body
          : JSON.stringify(body);

    const request = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        timeout,
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch {
              data = { raw: text.slice(0, 2000) };
            }
          }
          const status = response.statusCode || 0;
          resolve({ ok: status >= 200 && status < 300, status, data });
        });
      },
    );

    request.on('timeout', () => {
      request.destroy(new Error(`timeout after ${timeout}ms`));
    });
    request.on('error', (error) => {
      resolve({
        ok: false,
        status: 0,
        data: { error: { message: `magpie 不可达：${error?.message || error}` } },
      });
    });

    if (payload !== null) request.write(payload);
    request.end();
  });
}

/**
 * One request against the gateway. HTTP failures come back as
 * { ok: false, status, data } instead of throwing, so callers can show
 * magpie's own error message.
 *
 * @param {string} path gateway path, e.g. '/v1/models' or '/v1/magpie/admin/providers'
 * @param {{ method?: string, body?: unknown, timeout?: number }} [options]
 */
export async function magpieFetch(path, options = {}) {
  const base = await magpieBaseUrl();
  const key = String((await getSetting('magpie.adminKey')) || '').trim();
  const method = String(options.method || 'GET').toUpperCase();
  const timeout =
    Number(options.timeout) > 0 ? Number(options.timeout) : DEFAULT_TIMEOUT_MS;
  const suffix = path.startsWith('/') ? path : `/${path}`;

  const headers = { Accept: 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  return rawRequest(`${base}${suffix}`, { method, headers, body: options.body, timeout });
}

/** Compact state for the console header; never throws. */
export async function magpieStatus() {
  const hello = await magpieFetch('/api/hello', { timeout: 5000 });
  const models = hello.ok
    ? await magpieFetch('/v1/models', { timeout: 10000 })
    : { data: null };
  return {
    online: Boolean(hello.ok),
    version: String(hello.data?.version || ''),
    models: Array.isArray(models.data?.data) ? models.data.data.length : 0,
    baseUrl: await magpieBaseUrl(),
    hasAdminKey: Boolean(String((await getSetting('magpie.adminKey')) || '').trim()),
  };
}
