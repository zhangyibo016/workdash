/**
 * lib/browser/egressAgents.test.js — 「代理端口到底有没有人听」这一件事。
 *
 * 它存在的意义是把两种相反的失败分开：代理没人听（该改工具栏那一格）和代理活着、
 * 站点慢（该改的是网址或超时）。fetch 层看这两样是同一个超时，所以这里用真 socket
 * 测，别把判定写成一个猜。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { proxyReachable, proxyTcpTarget, _resetProbeCacheForTests } from './egressAgents.js';

test.afterEach(() => _resetProbeCacheForTests());

function listen() {
  const server = net.createServer();
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('代理地址拆成 TCP 端点：端口缺省按 scheme 补', () => {
  assert.deepEqual(proxyTcpTarget('http://127.0.0.1:7890'), { host: '127.0.0.1', port: 7890 });
  assert.deepEqual(proxyTcpTarget('http://host.docker.internal'), {
    host: 'host.docker.internal',
    port: 80,
  });
  assert.deepEqual(proxyTcpTarget('https://proxy.example'), { host: 'proxy.example', port: 443 });
  // 账号密码跟「连不连得上」无关，探测只看主机和端口。
  assert.deepEqual(proxyTcpTarget('http://user:pass@192.0.2.5:7890'), {
    host: '192.0.2.5',
    port: 7890,
  });
  // IPv6 得把 URL 的方括号去掉才交给 net。
  assert.deepEqual(proxyTcpTarget('http://[::1]:7890'), { host: '::1', port: 7890 });
  assert.equal(proxyTcpTarget('socks5://127.0.0.1:1080'), null);
  assert.equal(proxyTcpTarget('http://'), null);
  assert.equal(proxyTcpTarget(''), null);
});

test('有人听的地址算活着，短期内不再重探', async () => {
  const server = await listen();
  const proxy = `http://127.0.0.1:${server.address().port}`;
  const first = await proxyReachable(proxy);
  assert.equal(first.ok, true);
  assert.equal(first.code, 'CONNECTED');
  assert.equal((await proxyReachable(proxy)).code, 'CACHED');

  server.close();
  // 关掉以后马上再问，答的还是缓存里的「活着」——这就是省掉几十个探测的代价，
  // 所以只记 30 秒，过期自己重连。用注入的时钟把这段时间走完。
  assert.equal((await proxyReachable(proxy)).code, 'CACHED');
  const expired = await proxyReachable(proxy, { now: () => Date.now() + 31_000 });
  assert.equal(expired.ok, false);
});

test('没人听的端口探出失败，而且失败不进缓存', async () => {
  const server = await listen();
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const proxy = `http://127.0.0.1:${port}`;
  const res = await proxyReachable(proxy);
  assert.equal(res.ok, false);
  assert.match(res.code, /ECONNREFUSED|EADDRNOTAVAIL|ENETUNREACH/);
  // 工具栏里改对了就该立刻生效，不能把上一次的失败记着。
  assert.equal((await proxyReachable(proxy)).ok, false);
});

test('不成地址的代理直接判失败（不去猜端口）', async () => {
  assert.deepEqual(await proxyReachable('socks5://127.0.0.1:1080'), {
    ok: false,
    code: 'BAD_PROXY',
  });
});
