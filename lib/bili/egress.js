/**
 * lib/bili/egress.js — egress mode for the server-side Bilibili client.
 *
 * Single source of truth for "where do /api/bili requests exit from":
 *   'proxy'  — through the host-side http2socks shim (docker bridge gateway),
 *              which currently forwards via an ssh tunnel (VPS IP is what
 *              Bilibili sees).
 *   'direct' — this container's own network.
 *
 * State lives in module scope (per container process) and is flipped at
 * runtime by app/api/bili/egress — no restart, no env change. The actual
 * dialing is undici-with-ProxyAgent because Node's global fetch refuses
 * foreign dispatchers.
 */

const EGRESS_PROXY_URL = process.env.BILI_EGRESS_PROXY_URL || 'http://127.0.0.1:3128';

let mode = process.env.BILI_EGRESS_DEFAULT === 'direct' ? 'direct' : 'proxy';

export function getBiliEgress() {
  return mode;
}

export function setBiliEgress(next) {
  mode = next === 'direct' ? 'direct' : 'proxy';
  agent = null; // next proxied call rebuilds against the shim address
  return mode;
}

/** undici fetch + a cached ProxyAgent for the shim; falls back to global fetch. */
let undiciPromise = null;
let agent = null;

async function undiciParts() {
  if (!undiciPromise) {
    undiciPromise = import('undici').then((u) => ({ fetch: u.fetch, ProxyAgent: u.ProxyAgent }));
  }
  return undiciPromise;
}

/**
 * Drop-in for global fetch used by the bili client and media stream route.
 * Same signature, same Response; only the socket path changes with the mode.
 */
export async function biliFetch(url, init = {}) {
  if (mode === 'direct') return fetch(url, init);
  const { fetch: undiciFetch, ProxyAgent } = await undiciParts();
  if (!agent) agent = new ProxyAgent(EGRESS_PROXY_URL);
  return undiciFetch(url, { ...init, dispatcher: agent });
}
