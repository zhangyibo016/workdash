import test from 'node:test';
import assert from 'node:assert/strict';
import {
  firstAttemptTimeout,
  handleProxyRequest,
  resolveEgress,
  setEgressFetcherForTests,
  setProxyProbeForTests,
} from './proxyHandler.js';
import { joinProxy, originToken } from './proxyPath.js';
import { _resetForTests, cookieCount } from './cookieJar.js';
import { _resetForTests as _resetDocReferer } from './docReferer.js';
import { _resetForTests as resetEgress, setEgress as setEgressStore } from './egressStore.js';

const SELF = 'http://127.0.0.1:3003';
const S = 'sess1';
const T = originToken('https://example.com');
const POLICY = {
  allow: [],
  block: [],
  allowPrivate: false,
  maxBytes: 64 * 1024,
  timeoutMs: 5000,
  cookieJar: true,
  // 写方法默认开（站点接口大量是 POST），关掉就退回 405。
  allowWrites: true,
  maxWriteBytes: 64 * 1024,
  searchUrl: 'https://html.duckduckgo.com/html/?q=',
};

let calls = [];
function stubFetch(handler) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init, headers: new Headers(init?.headers || {}) });
    return handler(String(url), calls.length - 1);
  };
}

function upstream(status, body, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });
}

function requestFor(path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Request(new URL(path, SELF), { method, headers, body });
}

test.afterEach(() => {
  _resetForTests();
  _resetDocReferer();
});

test('内网目标在拨号之前就被拒（默认策略）', async () => {
  let dialed = false;
  stubFetch(() => {
    dialed = true;
    return upstream(200, '<html></html>');
  });
  const privateToken = originToken('http://127.0.0.1:9119');
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${privateToken}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'private_address');
  assert.equal(dialed, false, '策略不过就不该发起请求');
});

test('坏 token → 400，且不会拨号', async () => {
  let dialed = false;
  stubFetch(() => {
    dialed = true;
    return upstream(200, '');
  });
  const res = await handleProxyRequest({
    request: requestFor('/api/browser/sess1/not-a-token/x'),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'bad_token');
  assert.equal(dialed, false);
});

test('3xx 重定向到内网会被逐跳拦住（SSRF 主路径）', async () => {
  stubFetch((url, hop) => {
    if (hop === 0) {
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } });
    }
    return upstream(200, 'SHOULD NOT BE REACHED');
  });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'private_address');
  assert.equal(calls.length, 1, '第二跳不该发出去');
});

test('重定向超过 HOP_LIMIT 就报错，不会把 iframe 丢进无 Location 的 3xx', async () => {
  stubFetch(() => new Response(null, { status: 302, headers: { location: 'https://example.com/loop' } }));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'too_many_redirects');
  assert.equal(calls.length, 6, `应为 1+5 跳，实际 ${calls.length}`);
});

test('响应头按白名单重建：XFO/CSP 消失，只留 frame-ancestors self', async () => {
  stubFetch(() =>
    upstream(200, '<html><head><title>ok</title></head><body></body></html>', {
      'x-frame-options': 'DENY',
      'content-security-policy': "frame-ancestors 'none'",
      'content-security-policy-report-only': 'default-src none',
      'set-cookie': 'sid=abc; Path=/',
      'content-length': '12345',
      'content-encoding': 'gzip',
    }),
  );
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.headers.get('x-frame-options'), null);
  assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'self'");
  assert.equal(res.headers.get('content-security-policy-report-only'), null);
  assert.equal(res.headers.get('set-cookie'), null, '上游 cookie 不直接回给浏览器，只进 jar');
  assert.equal(res.headers.get('content-encoding'), null);
  assert.equal(res.headers.get('content-length'), null, '改写后长度变了，保留会截断页面');
  assert.ok(/text\/html/.test(res.headers.get('content-type')));
  assert.ok((await res.text()).includes('<title>ok</title>'));
});

test('HTML 被改写：注入 base，绝对链接进代理命名空间', async () => {
  stubFetch(() => upstream(200, '<html><head></head><body><a href="/next">n</a></body></html>'));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  const body = await res.text();
  assert.ok(body.includes(`<base href="/api/browser/${S}/${T}/"`), body.slice(0, 300));
  assert.ok(body.includes(`href="/api/browser/${S}/${T}/next"`), body);
});

test('404 页面不重写：把 not-found 变成可点导航等于说谎', async () => {
  const body = '<html><head></head><body><a href="/x">x</a></body></html>';
  stubFetch(() => upstream(404, body));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/missing`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 404);
  assert.equal(await res.text(), body);
});

test('上游 Set-Cookie 进 jar，同 session 同 host 的下一跳带上；跨 host 不带', async () => {
  stubFetch((url) => {
    if (url.includes('/login')) {
      return upstream(200, '<html><head></head></body></html>', { 'set-cookie': 'sid=top; Path=/' });
    }
    return upstream(200, '<html><head></head></body></html>');
  });
  await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/login`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(cookieCount(S), 1);

  await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/account`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(calls.at(-1).headers.get('cookie'), 'sid=top');

  const other = originToken('https://other.example');
  await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${other}/x`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(calls.at(-1).headers.get('cookie'), null, '别的站点拿不到 example 的 cookie');
});

test('写方法照样代理：请求体、Content-Type、同源 Origin 一起带给上游', async () => {
  // B 站取票就是这条形状：POST + application/json + 自定义头。以前 405 挡在门口，
  // 播放器拿不到 ticket 就一直转圈。
  stubFetch(() => upstream(200, '{"code":0}'));
  const body = JSON.stringify({ key: 'k', data: 'd' });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bili-mid': '123' },
      body,
    }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(Buffer.from(calls[0].init.body).toString('utf8'), body, '请求体要原样带上');
  assert.equal(calls[0].headers.get('content-type'), 'application/json');
  assert.equal(calls[0].headers.get('content-length'), String(Buffer.byteLength(body)));
  assert.equal(calls[0].headers.get('origin'), 'https://example.com', 'Origin 要像本站页面发的');
  assert.equal(calls[0].headers.get('x-bili-mid'), '123', '站点自己的接口头不能被白名单滤掉');
});

test('BROWSER_PROXY_ALLOW_WRITES=false 时写方法退回 405，且一个字节都不发', async () => {
  let dialed = false;
  stubFetch(() => {
    dialed = true;
    return upstream(200, 'ok');
  });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/submit`, { method: 'POST', body: 'a=1' }),
    policy: { ...POLICY, allowWrites: false },
    selfOrigin: SELF,
  });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('x-browser-error'), 'method_not_supported');
  assert.equal(dialed, false, '拒绝要在拨号之前');
});

test('303 之后按浏览器的规矩改成 GET 并丢掉请求体（表单提交不能被执行两遍）', async () => {
  stubFetch((url, i) => (i === 0 ? new Response(null, { status: 303, headers: { location: '/done' } }) : upstream(200, '<html><body>done</body></html>')));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/form`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'q=hello',
    }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[1].init.method, 'GET', '303 的下一跳该是 GET');
  assert.equal(calls[1].init.body, null, '请求体不能重发');
});

test('307/308 保留方法与请求体（这是它们和 303 的唯一区别）', async () => {
  stubFetch((url, i) => (i === 0 ? new Response(null, { status: 307, headers: { location: '/again' } }) : upstream(200, '<html><body>ok</body></html>')));
  await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/put`, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'abc' }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(calls[1].init.method, 'PUT');
  assert.equal(Buffer.from(calls[1].init.body).toString('utf8'), 'abc');
});

test('请求体超过 maxWriteBytes → 413，不带到上游去', async () => {
  let dialed = false;
  stubFetch(() => {
    dialed = true;
    return upstream(200, 'ok');
  });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(POLICY.maxWriteBytes + 1, 7).toString('latin1'),
    }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 413);
  assert.equal(res.headers.get('x-browser-error'), 'body_too_large');
  assert.equal(dialed, false);
});

test('进来的 Cookie / Authorization 头绝不转发给上游', async () => {
  stubFetch(() => upstream(200, '<html><head></head><body></body></html>'));
  await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`, {
      headers: { cookie: 'dashboard_session=SECRET', authorization: 'Bearer TOKEN' },
    }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  const sent = calls[0].headers;
  assert.equal(sent.get('cookie'), null, sent.get('cookie'));
  assert.equal(sent.get('authorization'), null);
  assert.match(sent.get('accept-encoding'), /identity/);
  assert.ok(sent.get('user-agent'), '该有个像浏览器的 UA');
});

test('BROWSER_PROXY_COOKIE_JAR=false 时完全不记录、不发送', async () => {
  stubFetch(() => upstream(200, '<html><head></head></body></html>', { 'set-cookie': 'sid=x' }));
  await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: { ...POLICY, cookieJar: false },
    selfOrigin: SELF,
  });
  assert.equal(cookieCount(S), 0);
  assert.equal(calls[0].headers.get('cookie'), null);
});

test('声明体积超限 → 413，不整块读进内存', async () => {
  stubFetch(() =>
    new Response('x'.repeat(10), {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(10 * 1024 * 1024) },
    }),
  );
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/big.png`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, 'too_large');
});

test('HTML 超上限 → 413（读完后按真实字节判）', async () => {
  stubFetch(() => upstream(200, '<html>' + 'x'.repeat(70 * 1024) + '</html>'));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/huge`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 413);
});

test('二进制子资源原样流式返回，content-type 保留', async () => {
  stubFetch(() => new Response(Buffer.from([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/png' } }));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/a.png`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3, 4]);
});

test('CSS 里的绝对 url() 被改写', async () => {
  stubFetch(() =>
    new Response('.a{background:url(https://example.com/i.png)}', {
      status: 200,
      headers: { 'content-type': 'text/css' },
    }),
  );
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/a.css`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  const css = await res.text();
  assert.ok(css.includes(`/api/browser/${S}/${T}/i.png`), css);
});

test('Range 请求要转给上游，206 的分片信息要还回播放器', async () => {
  // 播放器拖进度条发的是 Range，回的是 206 + Content-Range；这两个头掉了
  // 就只能从头播，一按进度条就黑屏。
  stubFetch(() =>
    new Response(' segment', {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-range': 'bytes 0-7/8',
        'accept-ranges': 'bytes',
        'content-length': '8',
      },
    }),
  );
  const res = await handleProxyRequest({
    request: new Request(`${SELF}/api/browser/${S}/${T}/clip.mp4`, { headers: { range: 'bytes=0-7' } }),
    policy: { ...POLICY, mediaMaxBytes: 1024 },
    selfOrigin: SELF,
  });
  assert.equal(calls[0].headers.get('range'), 'bytes=0-7', '拖动进度条靠这个头');
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), 'bytes 0-7/8');
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-length'), '8', '原样透传的正文，长度是真的');
});

test('上游乱报的 Content-Range 不收（不让我们自己的 origin 说出奇怪的东西）', async () => {
  stubFetch(() =>
    new Response('x', {
      status: 206,
      headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-7/8; drop-table', 'accept-ranges': 'bytes, gzip' },
    }),
  );
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/clip.mp4`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.headers.get('content-range'), null);
  assert.equal(res.headers.get('accept-ranges'), null);
});

test('媒体按自己的上限走：比文档上限大也要给，比媒体上限大就整条拒', async () => {
  const big = 'x'.repeat(200 * 1024);
  stubFetch(() =>
    new Response(big, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(big.length) } }),
  );
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/photo.jpg`),
    policy: { ...POLICY, mediaMaxBytes: 512 * 1024 },
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200, '200KB 的图在 64MB 的媒体上限内，不该被文档上限掐掉');
  assert.equal(res.headers.get('content-length'), String(big.length));

  stubFetch(() =>
    new Response(big, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(big.length) } }),
  );
  const over = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/photo.jpg`),
    policy: { ...POLICY, mediaMaxBytes: 64 * 1024 },
    selfOrigin: SELF,
  });
  assert.equal(over.status, 413);
  const body = await over.json();
  assert.equal(body.error, 'too_large');
  assert.equal(body.limit_bytes, String(64 * 1024), '要说清是哪个上限拦的');
});

test('改写过的正文绝不带着上游的 Content-Length 出去', async () => {
  stubFetch(() => upstream(200, '<html><head><title>ok</title></head><body></body></html>', { 'content-length': '12345' }));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.headers.get('content-length'), null, '留着旧长度会把改写后的页面截掉一截');
});

test('看过的那一页会成为同站资源的 Referer（防盗链 CDN 只放行这种请求）', async () => {
  _resetDocReferer();
  stubFetch(() => upstream(200, '<html><head><title>post</title></head><body>hi</body></html>'));
  await handleProxyRequest({
    request: new Request(`${SELF}/api/browser/${S}/${T}/post/1001`, { headers: { 'sec-fetch-mode': 'navigate' } }),
    policy: { ...POLICY, forwardReferer: true },
    selfOrigin: SELF,
  });

  stubFetch(() => upstream(200, 'bytes', { 'content-type': 'image/png' }));
  const img = await handleProxyRequest({
    request: new Request(`${SELF}/api/browser/${S}/${originToken('https://cdn.example.com')}/a.png`),
    policy: { ...POLICY, forwardReferer: true },
    selfOrigin: SELF,
  });
  assert.equal(img.status, 200);
  assert.equal(
    calls[0].headers.get('referer'),
    'https://example.com/post/1001',
    '图床在子域上，引用的就是正在看的这一页',
  );

  // 第三方只拿到 origin：防盗链要的“来自哪一站”够用，用户具体开着哪一页不外泄。
  stubFetch(() => upstream(200, 'stats', { 'content-type': 'image/gif' }));
  await handleProxyRequest({
    request: new Request(`${SELF}/api/browser/${S}/${originToken('https://pixel.other.test')}/g.gif`),
    policy: { ...POLICY, forwardReferer: true },
    selfOrigin: SELF,
  });
  assert.equal(calls[0].headers.get('referer'), 'https://example.com/', '跨站只报 origin');

  // 页面自己说不要外带，就一个字都不带。
  stubFetch(() =>
    upstream(200, '<html><head><title>x</title></head><body></body></html>', {
      'referrer-policy': 'no-referrer',
    }),
  );
  await handleProxyRequest({
    request: new Request(`${SELF}/api/browser/${S}/${T}/secret`, { headers: { 'sec-fetch-mode': 'navigate' } }),
    policy: { ...POLICY, forwardReferer: true },
    selfOrigin: SELF,
  });
  stubFetch(() => upstream(200, 'bytes', { 'content-type': 'image/png' }));
  await handleProxyRequest({
    request: new Request(`${SELF}/api/browser/${S}/${originToken('https://cdn.example.com')}/a.png`),
    policy: { ...POLICY, forwardReferer: true },
    selfOrigin: SELF,
  });
  assert.equal(calls[0].headers.get('referer'), null, 'no-referrer 的页面不牵连别的请求');

  // 重新记一页正常的，引用恢复。
  stubFetch(() => upstream(200, '<html><head><title>back</title></head><body></body></html>'));
  await handleProxyRequest({
    request: new Request(`${SELF}/api/browser/${S}/${T}/post/2002`, { headers: { 'sec-fetch-mode': 'navigate' } }),
    policy: { ...POLICY, forwardReferer: true },
    selfOrigin: SELF,
  });

  // 关掉开关就一个都不带。
  stubFetch(() => upstream(200, 'bytes', { 'content-type': 'image/png' }));
  await handleProxyRequest({
    request: new Request(`${SELF}/api/browser/${S}/${originToken('https://cdn.example.com')}/a.png`),
    policy: { ...POLICY, forwardReferer: false },
    selfOrigin: SELF,
  });
  assert.equal(calls[0].headers.get('referer'), null);
});

test('连不上的三种情形分别给出可执行的建议：端口/ DNS / TLS 端口说错协议', async () => {
  const cases = [
    { cause: { code: 'ECONNREFUSED' }, reason: 'upstream_unreachable', match: /Nothing is listening/, plaintext: false },
    { cause: { code: 'ENOTFOUND' }, reason: 'upstream_unreachable', match: /did not resolve/, plaintext: false },
    { cause: { code: 'ERR_SSL_WRONG_VERSION_NUMBER' }, reason: 'upstream_unreachable', match: /not with TLS/, plaintext: true },
    // 连不上和连得慢是两种原因，也是两种建议；undici 把它藏在 cause.code 里。
    { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' }, reason: 'upstream_timeout', match: /connection never completed/, plaintext: true },
  ];
  for (const { cause, reason, match, plaintext } of cases) {
    globalThis.fetch = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause });
    };
    const navigate = new Request(`${SELF}/api/browser/${S}/${T}/`, { headers: { 'sec-fetch-mode': 'navigate' } });
    const html = await (await handleProxyRequest({ request: navigate, policy: POLICY, selfOrigin: SELF })).text();
    assert.match(html, match, `${cause.code} 的建议没出现：${html.slice(0, 400)}`);
    // 明文端口那一条要真的给出可打的地址，而不只是讲道理。
    if (plaintext) assert.ok(html.includes('http://example.com'), html.slice(0, 600));

    globalThis.fetch = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause });
    };
    const json = await (
      await handleProxyRequest({ request: requestFor(`/api/browser/${S}/${T}/`), policy: POLICY, selfOrigin: SELF })
    ).json();
    assert.equal(json.error, reason, `${cause.code} 归错类`);
    assert.equal(json.detail, cause.code, 'errno 要透传给脚本读者');
  }
});

test('上游连不上 → 502 upstream_unreachable，不泄漏堆栈', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('fetch failed');
  };
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'upstream_unreachable');
});

test('指回本应用的路径被 self_reference 拦住', async () => {
  let dialed = false;
  stubFetch(() => {
    dialed = true;
    return upstream(200, '');
  });
  const selfToken = originToken(SELF);
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${selfToken}/api/hermes/bootstrap`),
    policy: { ...POLICY, allowPrivate: true },
    selfOrigin: SELF,
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'self_reference');
  assert.equal(dialed, false);
});

test('白名单模式：名单外的主机连 DNS 都不该去问', async () => {
  let dialed = false;
  stubFetch(() => {
    dialed = true;
    return upstream(200, '');
  });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${originToken('https://evil.com')}/`),
    policy: { ...POLICY, allow: ['example.com'] },
    selfOrigin: SELF,
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'host_not_allowed');
  assert.equal(dialed, false);
});

test('写方法的开关不放松地址策略：内网目标的 POST 仍在拨号之前被拒', async () => {
  let dialed = false;
  stubFetch(() => {
    dialed = true;
    return upstream(200, '');
  });
  const privateToken = originToken('http://192.168.1.1');
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${privateToken}/save`, { method: 'POST', body: 'x=1' }),
    policy: { ...POLICY, allowWrites: true },
    selfOrigin: SELF,
  });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('x-browser-error'), 'private_address');
  assert.equal(dialed, false, '策略先于请求体读取，也先于拨号');
});

// ── self_reference：一个进程有好几个地址都算“自己” ────────────────────────────
// 容器里 Next 造出来的 request.url 是绑定地址（0.0.0.0:3001），而浏览器用的是发布
// 端口（Host 头里的 127.0.0.1:3003）。以前只拿前者比对，于是
// `http://127.0.0.1:3001/api/models` —— 同一个 socket 换个回环别名 —— 代理照拨照返回。
const PRIVATE_OK = { ...POLICY, allowPrivate: true };

function containerRequest(path, headers = {}) {
  return new Request(new URL(path, 'http://0.0.0.0:3001'), {
    headers: { host: '127.0.0.1:3003', ...headers },
  });
}

async function expectSelfRefused(targetOrigin, { policy = PRIVATE_OK, headers = {} } = {}) {
  let dialed = false;
  stubFetch(() => {
    dialed = true;
    return upstream(200, '<html></html>');
  });
  const res = await handleProxyRequest({
    request: containerRequest(`/api/browser/${S}/${originToken(targetOrigin)}/api/models`, headers),
    policy,
  });
  return { res, dialed };
}

for (const alias of [
  'http://0.0.0.0:3001',
  'http://127.0.0.1:3001',
  'http://localhost:3001',
  'http://[::1]:3001',
  'http://127.0.0.1:3003',
]) {
  test(`${alias} 是本机自己的端口 → self_reference，且没有拨号`, async () => {
    const { res, dialed } = await expectSelfRefused(alias);
    const body = await res.json();
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(body.error, 'self_reference');
    assert.equal(dialed, false);
  });
}

test('转发链上的公网域名也算自己（X-Forwarded-Host）', async () => {
  const { res, dialed } = await expectSelfRefused('http://dash.example', {
    headers: { 'x-forwarded-host': 'dash.example' },
  });
  assert.equal((await res.json()).error, 'self_reference');
  assert.equal(dialed, false);
});

test('别名是按端口钉住的：同机别的服务照常浏览', async () => {
  const { res, dialed } = await expectSelfRefused('http://127.0.0.1:9119');
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(dialed, true, '换端口就不是我们，ALLOW_PRIVATE 的意义正在于此');
});

test('重定向兜回自己的端口，也要在拨号前断掉', async () => {
  let dialCount = 0;
  stubFetch((url) => {
    dialCount += 1;
    if (String(url).includes('redirect-me.test')) {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:3001/api/models' } });
    }
    return upstream(200, '<html></html>');
  });
  const res = await handleProxyRequest({
    request: containerRequest(`/api/browser/${S}/${originToken('https://redirect-me.test')}/`),
    policy: PRIVATE_OK,
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'self_reference');
  assert.equal(dialCount, 1, '第二跳不该拨出去');
});

// ── 上游返回的非 HTML 错误：导航位上不能直接甩一坨 JSON ──────────────────────
test('站点自己回 400 JSON：导航看到“它说了什么”，不是裸 JSON', async () => {
  stubFetch(() =>
    new Response('{"detail":"Invalid Host header. Use the bound hostname."}', {
      status: 400,
      headers: { 'content-type': 'application/json' },
    }),
  );
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`, { headers: { 'sec-fetch-mode': 'navigate' } }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 400);
  const body = await res.text();
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.ok(body.includes('The site itself answered with an error.'), body.slice(0, 200));
  assert.ok(body.includes('Invalid Host header'), '得把站点的话原样带出来');
  assert.ok(body.includes('bound hostname'), body.slice(0, 400));
});

test('同一条错误不是导航时原样透传（脚本要能解析）', async () => {
  const payload = '{"detail":"nope"}';
  stubFetch(() =>
    new Response(payload, { status: 400, headers: { 'content-type': 'application/json' } }),
  );
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`, { headers: { 'sec-fetch-mode': 'cors' } }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 400);
  assert.equal(await res.text(), payload);
});

test('站点的 HTML 错误页仍然原样返回，不包装', async () => {
  stubFetch(() => upstream(404, '<html><body><h1>Not found</h1></body></html>'));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/missing`, { headers: { 'sec-fetch-mode': 'navigate' } }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 404);
  const body = await res.text();
  assert.ok(body.includes('<h1>Not found</h1>'), body.slice(0, 200));
  assert.ok(!body.includes('WorkDash embedded browser'), '别把站点的 404 改写成我们的页面');
});

test('超长站点错误正文截断，不炸', async () => {
  stubFetch(() =>
    new Response('x'.repeat(200000), {
      status: 500,
      headers: { 'content-type': 'text/plain' },
    }),
  );
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`, { headers: { 'sec-fetch-mode': 'navigate' } }),
    policy: { ...POLICY, maxBytes: 1024 * 1024 },
    selfOrigin: SELF,
  });
  assert.equal(res.status, 500);
  const body = await res.text();
  assert.ok(body.includes('WorkDash embedded browser'));
  assert.ok(body.length < 10000, `页面本身不该被正文撑爆：${body.length}`);
});

test('代理地址里的 %2F 尾巴在拨号前还原成尾斜杠（目录接口少一个斜杠就 404）', async () => {
  stubFetch(() => upstream(200, '<html><body>ok</body></html>'));
  const path = joinProxy(S, originToken('https://www.apple.com'), '/search-services/suggestions/defaultlinks/');
  assert.ok(path.endsWith('%2F'), `joinProxy 没做转义: ${path}`);
  const res = await handleProxyRequest({
    request: new Request(`${SELF}${path}`, { headers: { 'sec-fetch-mode': 'navigate' } }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, 'https://www.apple.com/search-services/suggestions/defaultlinks/');
});

test('策略拒绝时原因写在头上：HEAD 没有正文，横幅只能这么读', async () => {
  stubFetch(() => upstream(200, '<html></html>'));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${originToken('http://169.254.169.254')}/`, {
      method: 'HEAD',
      headers: { 'sec-fetch-mode': 'navigate' },
    }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('x-browser-error'), 'private_address');
});

test('内网 https 的第一次尝试不等满超时（降级重试本来就排在后面）', () => {
  const POL = { timeoutMs: 15000 };
  assert.equal(firstAttemptTimeout('https://192.168.1.9:9119/', { private: true }, POL), 6000);
  // 公网：慢握手不是“改用明文”的理由，预算保持完整。
  assert.equal(firstAttemptTimeout('https://example.com/', { private: false }, POL), 15000);
  // 已经是 http、或判定缺失：没有重试可等，用完整预算。
  assert.equal(firstAttemptTimeout('http://192.168.1.9/', { private: true }, POL), 15000);
  assert.equal(firstAttemptTimeout('https://10.0.0.1/', null, POL), 15000);
  // 用户把超时调得比 6 秒还短时要尊重配置。
  assert.equal(firstAttemptTimeout('https://10.0.0.1/', { private: true }, { timeoutMs: 3000 }), 3000);
  // 没配超时也不能算出 NaN。
  assert.equal(firstAttemptTimeout('https://10.0.0.1/', { private: true }, {}), 6000);
});

// ---------------------------------------------------------------- 出网代理

let proxied = [];
function stubEgress(handler) {
  proxied = [];
  setEgressFetcherForTests(async (proxyUrl, url, init) => {
    proxied.push({ proxyUrl, url: String(url), init, headers: new Headers(init?.headers || {}) });
    return handler(String(url), proxied.length - 1);
  });
}

test.afterEach(() => {
  resetEgress();
  setEgressFetcherForTests(null);
  setProxyProbeForTests(null);
  proxied = [];
});

test('会话设了出网代理：这一条走代理，全局 fetch 一次都不碰', async () => {
  setEgressStore(S, 'http://127.0.0.1:7890');
  stubFetch(() => {
    throw new Error('设了代理就不该直连');
  });
  stubEgress(() => upstream(200, '<html><body>ok</body></html>'));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200);
  assert.equal(proxied.length, 1);
  assert.equal(proxied[0].proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(proxied[0].url, 'https://example.com/');
  assert.equal(res.headers.get('x-browser-egress'), 'http://127.0.0.1:7890');
});

test('带密码的代理地址不会回显给页面', async () => {
  setEgressStore(S, 'http://user:pass@192.0.2.5:7890');
  stubEgress(() => upstream(200, '<html></html>'));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.headers.get('x-browser-egress'), 'http://***:***@192.0.2.5:7890');
  assert.ok(!JSON.stringify([...res.headers]).includes('sekret'));
});

test('没设代理时行为完全不变：直连，也没有那个响应头', async () => {
  stubFetch(() => upstream(200, '<html></html>'));
  stubEgress(() => {
    throw new Error('没设代理不该走这一跳');
  });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(proxied.length, 0);
  assert.equal(res.headers.get('x-browser-egress'), null);
});

test('重定向的每一跳都用同一个代理', async () => {
  setEgressStore(S, 'http://127.0.0.1:7890');
  stubEgress((url, hop) =>
    hop === 0
      ? new Response(null, { status: 302, headers: { location: 'https://example.com/final' } })
      : upstream(200, `<html>${url}</html>`),
  );
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(
    proxied.map((item) => item.url),
    ['https://example.com/', 'https://example.com/final'],
  );
  assert.ok(proxied.every((item) => item.proxyUrl === 'http://127.0.0.1:7890'));
});

test('代理连不上时报的是代理，不是站点（不然人会去查网址）', async () => {
  setEgressStore(S, 'http://127.0.0.1:7890');
  const refuse = async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), {
      code: 'ECONNREFUSED',
    });
    throw err;
  };
  stubEgress(refuse);
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-browser-error'), 'egress_unreachable');
  // 子请求看到的是这个 JSON；页面自己看到的是文案。两条都得指到工具栏那一格。
  const json = await res.json();
  assert.equal(json.error, 'egress_unreachable');
  assert.equal(json.detail, 'ECONNREFUSED');
  stubEgress(refuse);
  const page = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`, {
      headers: { 'sec-fetch-mode': 'navigate' },
    }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  const html = await page.text();
  assert.match(html, /egress proxy/i);
  assert.match(html, /host\.docker\.internal/);
});

test('代理端口活着、只是站点慢：报站点超时，不冤枉代理', async () => {
  // 这一条是实测里翻出来的：代理确实收到了 CONNECT，慢的是它上游的站，
  // 但错误码却写成 egress_unreachable —— 用户会去查工具栏那一格，而那儿没问题。
  setEgressStore(S, 'http://127.0.0.1:7890');
  stubEgress(async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  });
  const probed = [];
  setProxyProbeForTests(async (proxy) => {
    probed.push(proxy);
    return { ok: true, code: 'CONNECTED' };
  });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-browser-error'), 'upstream_timeout');
  // 失败的那一条也得说清走了哪个代理，否则「经代理没等到」和「直连没等到」分不开。
  assert.equal(res.headers.get('x-browser-egress'), 'http://127.0.0.1:7890');
  assert.deepEqual(probed, ['http://127.0.0.1:7890']);
});

test('代理端口自己也没人听：这才该报代理', async () => {
  setEgressStore(S, 'http://127.0.0.1:7890');
  stubEgress(async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  });
  setProxyProbeForTests(async () => ({ ok: false, code: 'CONNECT_TIMEOUT' }));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.headers.get('x-browser-error'), 'egress_unreachable');
  assert.equal(res.headers.get('x-browser-egress'), 'http://127.0.0.1:7890');
});

test('没设代理时不去探代理端口', async () => {
  let probed = 0;
  setProxyProbeForTests(async () => {
    probed += 1;
    return { ok: true };
  });
  stubFetch(async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.headers.get('x-browser-error'), 'upstream_timeout');
  assert.equal(probed, 0);
});

test('镜像里没有 undici 时说得出口，而不是每条请求都糊一次', async () => {
  setEgressStore(S, 'http://127.0.0.1:7890');
  stubEgress(async () => {
    const err = new Error('egress_unavailable: MODULE_NOT_FOUND');
    err.reason = 'egress_unavailable';
    err.detail = 'MODULE_NOT_FOUND';
    throw err;
  });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('x-browser-error'), 'egress_unavailable');
});

test('BROWSER_PROXY_USER_EGRESS=false：会话里存的地址一律忽略', async () => {
  setEgressStore(S, 'http://127.0.0.1:7890');
  stubFetch(() => upstream(200, '<html></html>'));
  stubEgress(() => {
    throw new Error('页面自己指定的出口被禁了，这一跳不该发生');
  });
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: { ...POLICY, allowUserEgress: false },
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200);
  assert.equal(proxied.length, 0);
  assert.equal(calls.length, 1);
});

test('BROWSER_PROXY_UPSTREAM_URL 固定值盖过会话自己填的', async () => {
  setEgressStore(S, 'http://127.0.0.1:1');
  stubEgress(() => upstream(200, '<html></html>'));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/`),
    policy: { ...POLICY, egressPin: 'http://pin.example:7890' },
    selfOrigin: SELF,
  });
  assert.equal(res.headers.get('x-browser-egress'), 'http://pin.example:7890');
  assert.equal(proxied[0].proxyUrl, 'http://pin.example:7890');
});

test('resolveEgress：显式 > 固定 > 会话，坏的固定值退回直连', () => {
  assert.equal(resolveEgress({ egressProxy: 'http://a:1' }, 's'), 'http://a:1');
  assert.equal(resolveEgress({ egressPin: 'http://b:2' }, 's'), 'http://b:2');
  assert.equal(resolveEgress({ egressPin: 'socks5://b:2' }, 's'), null);
  setEgressStore('s', 'http://c:3');
  assert.equal(resolveEgress({}, 's'), 'http://c:3');
  assert.equal(resolveEgress({ allowUserEgress: false }, 's'), null);
  assert.equal(resolveEgress({}, ''), null);
});

test('设了代理也不放宽目标检查：内网目标仍在拨号前被拒', async () => {
  setEgressStore(S, 'http://127.0.0.1:7890');
  stubEgress(() => upstream(200, '<html></html>'));
  const privateToken = originToken('http://127.0.0.1:9119');
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${privateToken}/`),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('x-browser-error'), 'private_address');
  assert.equal(proxied.length, 0);
});

test('写方法带着代理地址也一样：POST 的体从代理出去', async () => {
  setEgressStore(S, 'http://127.0.0.1:7890');
  stubEgress(() => upstream(200, '{"code":0}'));
  const res = await handleProxyRequest({
    request: requestFor(`/api/browser/${S}/${T}/x`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    }),
    policy: POLICY,
    selfOrigin: SELF,
  });
  assert.equal(res.status, 200);
  assert.equal(proxied.length, 1);
  assert.equal(proxied[0].init.method, 'POST');
  assert.equal(Buffer.from(proxied[0].init.body).toString(), '{"a":1}');
  assert.equal(proxied[0].headers.get('content-type'), 'application/json');
});
