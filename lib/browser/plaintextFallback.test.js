import test from 'node:test';
import assert from 'node:assert/strict';
import { handleProxyRequest } from './proxyHandler.js';
import { originToken } from './proxyPath.js';
import { _resetForTests } from './cookieJar.js';

const SELF = 'http://127.0.0.1:3003';
const S = 'sess-d';
const PRIVATE_HTTPS = 'https://10.0.0.7:9119/';
const PUBLIC_HTTPS = 'https://example.com/';
const T_PRIV = originToken(PRIVATE_HTTPS);
const T_PUB = originToken(PUBLIC_HTTPS);

const POLICY = {
  allow: [],
  block: [],
  allowPrivate: true,
  maxBytes: 64 * 1024,
  timeoutMs: 5000,
  cookieJar: false,
};

let dialed = [];
function fetchFailsThenHtml(body) {
  dialed = [];
  globalThis.fetch = async (url) => {
    dialed.push(String(url));
    if (dialed.length === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
  };
}

function req(token) {
  return new Request(`${SELF}/api/browser/${S}/${token}/`, { headers: { 'sec-fetch-mode': 'navigate' } });
}

test.afterEach(() => _resetForTests());

test('私网 https 连不上 → 同址 http 重试一次，页头说明降级', async () => {
  fetchFailsThenHtml('<html><body><h1>hermes</h1></body></html>');
  const res = await handleProxyRequest({ request: req(T_PRIV), policy: POLICY, selfOrigin: SELF });
  assert.equal(res.status, 200);
  assert.deepEqual(dialed, [PRIVATE_HTTPS, 'http://10.0.0.7:9119/'], '应只重试一次明文同址');
  assert.equal(res.headers.get('x-browser-note'), 'downgraded-to-http');
  const html = await res.text();
  // 改写基准必须跟着换成真正取到内容的 origin，否则子资源又回去敲 9119 的 TLS 口。
  assert.ok(html.includes(originToken('http://10.0.0.7:9119')), html.slice(0, 300));
});

test('公网主机绝不降级成明文', async () => {
  fetchFailsThenHtml('<html><body>x</body></html>');
  const res = await handleProxyRequest({ request: req(T_PUB), policy: POLICY, selfOrigin: SELF });
  assert.equal(res.status, 502);
  assert.deepEqual(dialed, [PUBLIC_HTTPS], '公网只拨一次');
  assert.equal(res.headers.get('x-browser-note'), null);
});

test('证书问题不靠降级解决', async () => {
  dialed = [];
  globalThis.fetch = async (url) => {
    dialed.push(String(url));
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } });
  };
  const res = await handleProxyRequest({ request: new Request(`${SELF}/api/browser/${S}/${T_PRIV}/`), policy: POLICY, selfOrigin: SELF });
  assert.equal(res.status, 502);
  assert.deepEqual(dialed, [PRIVATE_HTTPS]);
  const body = await res.json();
  assert.equal(body.detail, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
});

test('第一次 https 是被我们自己的表掐掉的（没有 errno），重试照样发生', async () => {
  // 短预算故意留给内网 https：客户端不报错，是我们主动 abort。AbortError 上
  // 没有任何 code，若只看 errno 就会漏掉这一类 —— 用户看到的是超时而不是页面。
  dialed = [];
  globalThis.fetch = async (url) => {
    dialed.push(String(url));
    if (dialed.length === 1) throw Object.assign(new Error('This operation was interrupted'), { name: 'AbortError' });
    return new Response('<html><body><h1>hermes</h1></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  const res = await handleProxyRequest({ request: req(T_PRIV), policy: POLICY, selfOrigin: SELF });
  assert.equal(res.status, 200);
  assert.deepEqual(dialed, [PRIVATE_HTTPS, 'http://10.0.0.7:9119/']);
  assert.equal(res.headers.get('x-browser-note'), 'downgraded-to-http');
});

test('计时器掐掉的请求即使包在 TypeError 里也认成超时', async () => {
  // undici 有时把 abort 藏在 cause 下面：`TypeError: fetch failed` +
  // `cause.name === 'AbortError'`。只看最外层的名字会判成“连不上别的什么”，
  // 于是内网明文重试永远不会被考虑。
  dialed = [];
  globalThis.fetch = async (url) => {
    dialed.push(String(url));
    if (dialed.length === 1) {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('This operation was interrupted'), { name: 'AbortError', code: 20 }),
      });
    }
    return new Response('<html><body><h1>hermes</h1></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  const res = await handleProxyRequest({ request: req(T_PRIV), policy: POLICY, selfOrigin: SELF });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-browser-note'), 'downgraded-to-http');
});

test('DOMException 的数字 code（20）不会被当成错误详情交给用户', async () => {
  dialed = [];
  globalThis.fetch = async () => {
    dialed.push('x');
    throw Object.assign(new Error('This operation was interrupted'), { name: 'AbortError', code: 20 });
  };
  // 非导航请求拿 JSON，正好看得清 detail 字段。
  const res = await handleProxyRequest({
    request: new Request(`${SELF}/api/browser/${S}/${T_PRIV}/robots.txt`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 502);
  assert.equal(dialed.length, 2, '两次都该试');
  const body = await res.json();
  assert.equal(body.error, 'upstream_timeout');
  assert.ok(body.detail !== '20' && body.detail !== 20, `detail 不该是那个数字: ${JSON.stringify(body.detail)}`);
});

test('http 也连不上时，报用户输入的那个地址', async () => {
  dialed = [];
  globalThis.fetch = async (url) => {
    dialed.push(String(url));
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  };
  const res = await handleProxyRequest({ request: req(T_PRIV), policy: POLICY, selfOrigin: SELF });
  assert.equal(res.status, 502);
  assert.equal(dialed.length, 2, '两次都要试过');
  const html = await res.text();
  assert.ok(html.includes(PRIVATE_HTTPS), '错误页应指向 https 原址');
  assert.ok(!html.includes('x-browser-note'));
});
