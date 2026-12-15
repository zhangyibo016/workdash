import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearHermesBootstrapCache,
  deleteSession,
  getLatestDescendant,
  getSession,
  getSessionMessages,
  listProfiles,
  listSessions,
  renameSession,
  searchSessions,
} from './api.js';

const ORIGINAL_FETCH = globalThis.fetch;

function captureFetch({ snapshot = true } = {}) {
  const urls = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    urls.push(target);
    if (target.includes('/api/hermes/bootstrap')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          token: 'tok',
          basePath: '/hermes',
          wsPath: '/hermes/api/ws',
          authRequired: false,
        }),
      };
    }
    if (target.includes('/mutation-snapshot')) {
      if (!snapshot) {
        return {
          ok: false,
          status: 404,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => '{"detail":"Not Found"}',
          json: async () => ({ detail: 'Not Found' }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          session_id: 's-1',
          exists: true,
          runtime_revision: 3,
          runtime_generation: 1,
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true }),
    };
  };
  return urls;
}

describe('hermes api profile query threading', () => {
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    clearHermesBootstrapCache();
  });

  it('listSessions omits profile for the default', async () => {
    const urls = captureFetch();
    await listSessions({ limit: 10 });
    assert.ok(!urls[1].includes('profile='), urls[1]);
  });

  it('listSessions appends ?profile=', async () => {
    const urls = captureFetch();
    await listSessions({ limit: 10, profile: 'coding' });
    assert.ok(urls[1].includes('profile=coding'), urls[1]);
  });

  it('searchSessions appends profile alongside q', async () => {
    const urls = captureFetch();
    await searchSessions('hello world', { profile: 'coding' });
    assert.ok(urls[1].includes('q=hello+world'), urls[1]);
    assert.ok(urls[1].includes('profile=coding'), urls[1]);
  });

  it('getSession goes through the trimming proxy; latest-descendant uses the gateway', async () => {
    const urls = captureFetch();
    await getSession('s-1', { profile: 'coding' });
    await getLatestDescendant('s-1', { profile: 'coding' });
    assert.ok(
      urls.some((url) =>
        url.endsWith('/api/hermes/session/s-1?profile=coding'),
      ),
      urls.join('\n'),
    );
    assert.ok(
      urls.some((url) =>
        url.endsWith('/api/sessions/s-1/latest-descendant?profile=coding'),
      ),
      urls.join('\n'),
    );
  });

  it('getSessionMessages keeps offset/limit and adds profile', async () => {
    const urls = captureFetch();
    await getSessionMessages('s-1', { offset: 5, limit: 500, profile: 'coding' });
    const qs = new URL(urls[1], 'http://localhost').searchParams;
    assert.equal(qs.get('offset'), '5');
    assert.equal(qs.get('limit'), '500');
    assert.equal(qs.get('profile'), 'coding');
  });

  it('renameSession / deleteSession fence the mutation with a revision snapshot', async () => {
    const urls = captureFetch();
    await renameSession('s-1', { title: 'x' }, { profile: 'coding' });
    await deleteSession('s-1', { profile: 'coding' });
    assert.ok(
      urls.some((url) =>
        url.endsWith('/api/sessions/s-1/mutation-snapshot?profile=coding'),
      ),
      urls.join('\n'),
    );
    const patch = urls.find((url) => url.endsWith('/api/sessions/s-1?profile=coding'));
    assert.ok(patch, urls.join('\n'));
    const del = urls.find(
      (url) =>
        url.includes('/api/sessions/s-1?') &&
        url.includes('expected_revision=3') &&
        url.includes('expected_generation=1') &&
        url.includes('request_id='),
    );
    assert.ok(del, urls.join('\n'));
  });

  it('falls back to an unfenced write when the snapshot route is absent', async () => {
    const urls = captureFetch({ snapshot: false });
    await deleteSession('s-1');
    const del = urls.at(-1);
    assert.ok(del.endsWith('/api/sessions/s-1'), del);
    assert.ok(!del.includes('expected_revision'), del);
  });

  it('listProfiles hits /api/profiles', async () => {
    const urls = captureFetch();
    await listProfiles();
    assert.ok(urls[1].endsWith('/api/profiles'), urls[1]);
  });
});
