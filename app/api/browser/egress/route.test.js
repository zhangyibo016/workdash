/**
 * app/api/browser/egress/route.test.js — 工具栏那一格的接口。
 *
 * 这个端点是「由调用方决定流量从哪儿走」的唯一入口，所以它的边界比功能本身更值得
 * 测：谁能设、设到哪个会话上、运维关掉之后还设不设得进去。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { callerRefusal, DELETE as deleteEgress, GET as getEgress, POST as postEgress } from './route.js';
import { _resetForTests, egressFor } from '@/lib/browser/egressStore';

const SELF = 'http://127.0.0.1:3003';
const SESSION = 'abc123XY';

function requestFor(path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Request(new URL(path, SELF), { method, headers, body });
}

function post(body, headers = {}) {
  return requestFor('/api/browser/egress', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const ENV_KEYS = [
  'BROWSER_PROXY_USER_EGRESS',
  'BROWSER_PROXY_UPSTREAM_URL',
  'BROWSER_PROXY_ALLOWED_HOSTS',
];
let saved = {};

test.beforeEach(() => {
  _resetForTests();
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

test.afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test('填一个代理地址就登记到这个会话上', async () => {
  const res = await postEgress(post({ session: SESSION, proxy: 'http://127.0.0.1:7890' }));
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.proxy, 'http://127.0.0.1:7890');
  assert.equal(egressFor(SESSION), 'http://127.0.0.1:7890');
});

test('密码只留在服务端：响应里看不到', async () => {
  const res = await postEgress(post({ session: SESSION, proxy: 'http://user:pass@192.0.2.5:7890' }));
  const text = await res.text();
  assert.match(egressFor(SESSION), /sekret/);
  assert.ok(!text.includes('sekret'), text);
  assert.match(text, /\*\*\*/);
});

test('空值就是清除，回到直连', async () => {
  await postEgress(post({ session: SESSION, proxy: 'http://127.0.0.1:7890' }));
  const res = await postEgress(post({ session: SESSION, proxy: '' }));
  assert.equal((await res.json()).proxy, null);
  assert.equal(egressFor(SESSION), null);
});

test('坏地址用得到具体原因（SOCKS 那种要说清不支持）', async () => {
  const res = await postEgress(post({ session: SESSION, proxy: 'socks5://127.0.0.1:1080' }));
  const json = await res.json();
  assert.equal(res.status, 400);
  assert.equal(json.error, 'proxy_scheme');
  assert.match(json.message, /SOCKS/);
  assert.equal(egressFor(SESSION), null);
});

test('没有会话 id 就无从下手', async () => {
  const res = await postEgress(post({ proxy: 'http://127.0.0.1:7890' }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'bad_session');
});

test('非 JSON 的请求体不会炸', async () => {
  const res = await postEgress(
    requestFor('/api/browser/egress', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{oops',
    }),
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'bad_json');
});

test('别的网站不能替这个看板设出口（Origin）', async () => {
  const res = await postEgress(
    post(
      { session: SESSION, proxy: 'http://attacker.example:9' },
      { origin: 'https://evil.example' },
    ),
  );
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'bad_origin');
  assert.equal(egressFor(SESSION), null);
});

test('别的网站也不能靠不带 Origin 蒙过去（Sec-Fetch-Site）', async () => {
  const res = await postEgress(
    post({ session: SESSION, proxy: 'http://attacker.example:9' }, { 'sec-fetch-site': 'cross-site' }),
  );
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'cross_site');
});

test('设了允许清单时，代理地址也得在清单里 —— 不然清单成了摆设', async () => {
  process.env.BROWSER_PROXY_ALLOWED_HOSTS = 'pin.example';
  const res = await postEgress(post({ session: SESSION, proxy: 'http://elsewhere.example:7890' }));
  const json = await res.json();
  assert.equal(res.status, 403);
  assert.equal(json.error, 'host_not_allowed');
  assert.equal(egressFor(SESSION), null);
});

test('清单内的代理地址照收；清除永远允许（回到直连不该被拦）', async () => {
  process.env.BROWSER_PROXY_ALLOWED_HOSTS = 'pin.example';
  const ok = await postEgress(post({ session: SESSION, proxy: 'http://pin.example:7890' }));
  assert.equal(ok.status, 200);
  assert.equal(egressFor(SESSION), 'http://pin.example:7890');
  const cleared = await postEgress(post({ session: SESSION, proxy: '' }));
  assert.equal(cleared.status, 200);
  assert.equal(egressFor(SESSION), null);
});

test('内网代理地址不被私网规则拦（合法的代理就在本机/宿主机上），但目标仍然逐跳检查', async () => {
  const res = await postEgress(post({ session: SESSION, proxy: 'http://host.docker.internal:7890' }));
  assert.equal(res.status, 200);
  assert.equal(egressFor(SESSION), 'http://host.docker.internal:7890');
});

test('BROWSER_PROXY_USER_EGRESS=false：页面自己填的一律不收', async () => {
  process.env.BROWSER_PROXY_USER_EGRESS = 'false';
  const res = await postEgress(post({ session: SESSION, proxy: 'http://127.0.0.1:7890' }));
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'user_egress_disabled');
  // GET 照样能读，界面才知道为什么那一格是灰的。
  const view = await getEgress(requestFor(`/api/browser/egress?session=${SESSION}`));
  assert.equal((await view.json()).userAllowed, false);
});

test('BROWSER_PROXY_UPSTREAM_URL 固定时，明说“你填的不生效”而不是假装成功', async () => {
  process.env.BROWSER_PROXY_UPSTREAM_URL = 'http://pin.example:7890';
  const res = await postEgress(post({ session: SESSION, proxy: 'http://127.0.0.1:7890' }));
  const json = await res.json();
  assert.equal(res.status, 409);
  assert.equal(json.error, 'egress_pinned');
  assert.equal(json.proxy, 'http://pin.example:7890');
  assert.equal(egressFor(SESSION), null);

  const view = await getEgress(requestFor(`/api/browser/egress?session=${SESSION}`));
  const seen = await view.json();
  assert.equal(seen.pinned, 'http://pin.example:7890');
  assert.equal(seen.proxy, 'http://pin.example:7890');
});

test('GET 报的是会话现在真正走哪儿', async () => {
  await postEgress(post({ session: SESSION, proxy: 'http://127.0.0.1:7890' }));
  const view = await getEgress(
    requestFor('/api/browser/egress', { headers: { 'x-browser-session': SESSION } }),
  );
  const json = await view.json();
  assert.equal(json.ok, true);
  assert.equal(json.proxy, 'http://127.0.0.1:7890');
  assert.equal(json.pinned, null);
  assert.ok(['ready', 'missing', 'unknown'].includes(json.backend), json.backend);
  assert.equal(view.headers.get('cache-control'), 'no-store');
});

test('另一个会话读不到它没设过的地址', async () => {
  await postEgress(post({ session: SESSION, proxy: 'http://127.0.0.1:7890' }));
  const view = await getEgress(requestFor('/api/browser/egress?session=other99'));
  assert.equal((await view.json()).proxy, null);
});

test('DELETE 清除一个会话的设置', async () => {
  await postEgress(post({ session: SESSION, proxy: 'http://127.0.0.1:7890' }));
  const res = await deleteEgress(requestFor(`/api/browser/egress?session=${SESSION}`, { method: 'DELETE' }));
  assert.equal((await res.json()).proxy, null);
  assert.equal(egressFor(SESSION), null);
});

test('跨源的 DELETE 也一样被拒', async () => {
  await postEgress(post({ session: SESSION, proxy: 'http://127.0.0.1:7890' }));
  const res = await deleteEgress(
    requestFor(`/api/browser/egress?session=${SESSION}`, {
      method: 'DELETE',
      headers: { origin: 'https://evil.example' },
    }),
  );
  assert.equal(res.status, 403);
  assert.equal(egressFor(SESSION), 'http://127.0.0.1:7890');
});

test('同源判定比的是 Host 头，不是 request.url —— 容器里 request.url 是 0.0.0.0:3001', () => {
  // 这一条就是第一次上线实测挂掉的地方：看板自己发的同源 POST 被判成 bad_origin。
  assert.equal(callerRefusal({ origin: 'http://127.0.0.1:3003', host: '127.0.0.1:3003' }), '');
  assert.equal(
    callerRefusal({ origin: 'http://127.0.0.1:3003', host: '127.0.0.1:3003', site: 'same-origin' }),
    '',
  );
  // 反向代理在前面时，X-Forwarded-Host 才是用户看到的那个地址。
  assert.equal(
    callerRefusal({ origin: 'https://dash.example', host: '0.0.0.0:3001', forwardedHost: 'dash.example' }),
    '',
  );
  // 别的站带来的 Origin / Sec-Fetch-Site 一律不收。
  assert.equal(callerRefusal({ origin: 'https://evil.example', host: '127.0.0.1:3003' }), 'bad_origin');
  assert.equal(callerRefusal({ host: '127.0.0.1:3003', site: 'cross-site' }), 'cross_site');
  assert.equal(callerRefusal({ host: '127.0.0.1:3003', site: 'same-origin' }), '');
  // 拿不到自己的 Host 时，带 Origin 的请求不放行（宁可拒错不肯放行）。
  assert.equal(callerRefusal({ origin: 'http://anything', host: '' }), 'bad_origin');
  // 本机 curl 这类不带 Origin 的照旧放行。
  assert.equal(callerRefusal({ host: '127.0.0.1:3003' }), '');
  // 容器自己的绑定地址也是「自己」：直连 3001 的本机工具照样能用。
  assert.equal(callerRefusal({ origin: 'http://0.0.0.0:3001', host: '', selfHost: '0.0.0.0:3001' }), '');
  // 反代没转发 X-Forwarded-Host 时（nginx 默认把 Host 设成上游名），认不出公网来源，
  // 只能拒——这不是误伤，是告诉运维「请转发 X-Forwarded-Host」。
  assert.equal(callerRefusal({ origin: 'https://dash.example', host: 'workdash:3001', selfHost: '0.0.0.0:3001' }), 'bad_origin');
  // 畸形 Origin 不参与比较。
  assert.equal(callerRefusal({ origin: 'not-a-url', host: '127.0.0.1:3003' }), 'bad_origin');
});

test('带同源 Origin 的 POST 真能通过（Request 上 host 头保留时）', async () => {
  const req = requestFor('/api/browser/egress', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1:3003', origin: 'http://127.0.0.1:3003' },
    body: JSON.stringify({ session: SESSION, proxy: 'http://host.docker.internal:8899' }),
  });
  if (req.headers.get('host') !== '127.0.0.1:3003') {
    // undici 把 host 当受限头删掉时这条用例不适用（纯函数那条已经覆盖了逻辑）。
    return;
  }
  const res = await postEgress(req);
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.proxy, 'http://host.docker.internal:8899');
});
