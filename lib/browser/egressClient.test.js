import test from 'node:test';
import assert from 'node:assert/strict';
import { pushEgress, readEgressStatus } from './egressClient.js';

function fakeFetch(spy) {
  return async (url, init) => {
    spy.push({ url, init });
    return new Response(JSON.stringify({ ok: true, proxy: 'http://127.0.0.1:7890' }), {
      headers: { 'content-type': 'application/json' },
    });
  };
}

test('pushEgress 把会话和地址一起 POST 出去', async () => {
  const spy = [];
  const res = await pushEgress('s1', 'http://127.0.0.1:7890', fakeFetch(spy));
  assert.equal(res.ok, true);
  assert.equal(spy[0].url, '/api/browser/egress');
  assert.equal(spy[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(spy[0].init.body), { session: 's1', proxy: 'http://127.0.0.1:7890' });
});

test('没有会话 id 就不发请求（新标签页还没 hydrated）', async () => {
  const spy = [];
  const res = await pushEgress('', 'http://127.0.0.1:7890', fakeFetch(spy));
  assert.equal(res.ok, false);
  assert.equal(res.error, 'no_session');
  assert.equal(spy.length, 0);
  await readEgressStatus('', fakeFetch(spy));
  assert.equal(spy.length, 0);
});

test('接口挂了也不抛：浏览本身不该被这个设置拖住', async () => {
  const res = await pushEgress('s1', 'http://x:1', async () => {
    throw new TypeError('Failed to fetch');
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /Failed to fetch/);
  const view = await readEgressStatus('s1', async () => new Response('not json'));
  assert.equal(view.ok, false);
});

test('服务端说不行就是不行，原因带回来给界面显示', async () => {
  const res = await pushEgress('s1', 'http://x:1', async () =>
    new Response(JSON.stringify({ ok: false, error: 'egress_pinned', proxy: 'http://pin:1' }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, 'egress_pinned');
  assert.equal(res.proxy, 'http://pin:1');
  assert.equal(res.status, 409);
});
