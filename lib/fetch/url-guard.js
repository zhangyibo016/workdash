/**
 * lib/fetch/url-guard.js — reject capture URLs that point inside the network.
 *
 * The capture route fetches a URL supplied from the browser, which is a
 * server-side request forgery surface: without a guard, `http://127.0.0.1:9119`
 * or `http://169.254.169.254/…` would turn the dashboard into a proxy for the
 * host's internal services. Public hosts are allowed; everything else needs
 * FETCH_ALLOW_PRIVATE_HOSTS.
 *
 * DNS resolution is not pinned here, so a hostile name that resolves to a
 * private address is still reachable at fetch time. The guard stops the
 * obvious cases (literal IPs, localhost, *.local); it is not a DNS-rebinding
 * defence.
 */

import config from '@/lib/config';
import { CaptureError } from './errors.js';

/** Suffixes that are never public. */
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/**
 * True for loopback / link-local / RFC1918 / unique-local literals.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isPrivateHost(hostname) {
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return true;
  }

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }

  // IPv6 loopback / unique-local / link-local.
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return true;
    if (host.startsWith('fc') || host.startsWith('fd')) return true;
    if (host.startsWith('fe80')) return true;
    return false;
  }

  // A bare label with no dot is an intranet name.
  return !host.includes('.');
}

/**
 * Parse and validate a user-supplied capture URL.
 * @param {string} raw
 * @returns {URL}
 * @throws {CaptureError}
 */
export function assertAllowedUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) throw new CaptureError('请填写要抓取的网址');

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new CaptureError('网址格式不正确，需要以 http:// 或 https:// 开头');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CaptureError('只支持 http/https 网址');
  }

  if (!config.fetchAllowPrivateHosts && isPrivateHost(url.hostname)) {
    throw new CaptureError('出于安全考虑，不能抓取内网或本机地址');
  }

  return url;
}
