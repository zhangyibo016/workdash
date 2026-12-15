import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkTarget,
  isPrivateHostname,
  isPrivateIpv4,
  normalizeAddressInput,
  parseHttpUrl,
  parseIpv4,
  policyFromEnv,
  resolveSearchUrl,
} from './urlPolicy.js';

test('parseIpv4: 四段十进制，拒绝前导零和非四段形式', () => {
  assert.deepEqual(parseIpv4('8.8.8.8'), [8, 8, 8, 8]);
  assert.equal(parseIpv4('1.2.3'), null);
  assert.equal(parseIpv4('1.2.3.4.5'), null);
  // 前导零被某些解析器当八进制处理，是经典 SSRF 手法，必须拒绝。
  assert.equal(parseIpv4('010.0.0.1'), null);
  assert.equal(parseIpv4('256.0.0.1'), null);
});

test('isPrivateIpv4: 环回/RFC1918/链路本地/CGNAT/组播全部拦下', () => {
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    // 192.0.0/24 与 TEST-NET 段本来就不该出现在公网上，一并拦掉。
    '192.0.0.1',
    '192.0.2.1',
  ]) {
    assert.equal(isPrivateIpv4(parseIpv4(ip)), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '192.167.1.1']) {
    assert.equal(isPrivateIpv4(parseIpv4(ip)), false, ip);
  }
});

test('isPrivateHostname: 主机名层面的内网判定', () => {
  assert.equal(isPrivateHostname('localhost'), true);
  // FQDN 写法（尾点）解析结果和 `localhost` 相同，不能绕过判断。
  assert.equal(isPrivateHostname('LOCALHOST.'), true);
  assert.equal(isPrivateHostname('db.internal'), true);
  assert.equal(isPrivateHostname('nas.local'), true);
  assert.equal(isPrivateHostname('[::1]'), true);
  assert.equal(isPrivateHostname('[fd00::1]'), true);
  assert.equal(isPrivateHostname('[fe80::1]'), true);
  assert.equal(isPrivateHostname('[::ffff:127.0.0.1]'), true);
  // 6to4 把 192.168.1.0 编成 2002:c0a8:0100:: —— 只看 v4 字面量会漏。
  assert.equal(isPrivateHostname('[2002:c0a8:0100::1]'), true);
  assert.equal(isPrivateHostname('[2606:4700:4700::1111]'), false);
  assert.equal(isPrivateHostname('example.com'), false);
});

test('isPrivateHostname: 单标签名一律视为内网（db、redis、hermes）', () => {
  // 容器网络里 `db` 是真的能解析到的，而搜索域会自动补后缀。
  assert.equal(isPrivateHostname('db'), true);
  assert.equal(isPrivateHostname(''), true);
});

test('parseHttpUrl: 只接受 http(s)，拒绝夹带凭证', () => {
  assert.equal(parseHttpUrl('https://example.com/x')?.host, 'example.com');
  assert.ok(parseHttpUrl('http://example.com'));
  assert.equal(parseHttpUrl('file:///etc/passwd'), null);
  assert.equal(parseHttpUrl('gopher://10.0.0.1:11211/_set'), null);
  assert.equal(parseHttpUrl('https://admin:pw@example.com'), null);
  assert.equal(parseHttpUrl('not a url'), null);
});

test('normalizeAddressInput: 补协议、识别短语走搜索', () => {
  assert.equal(normalizeAddressInput('example.com'), 'https://example.com/');
  assert.equal(normalizeAddressInput('HTTPS://Example.COM/a'), 'https://example.com/a');
  assert.equal(normalizeAddressInput('example.com:8080/x'), 'https://example.com:8080/x');
  assert.equal(
    normalizeAddressInput('how do i center a div', { searchUrl: resolveSearchUrl('ddg') }),
    'https://html.duckduckgo.com/html/?q=how%20do%20i%20center%20a%20div',
  );
  assert.equal(normalizeAddressInput('   '), null);
  assert.equal(normalizeAddressInput('javascript:alert(1)'), null);
  assert.equal(normalizeAddressInput('data:text/html,hi'), null);
});

test('resolveSearchUrl: 命名引擎与自定义 ?q= 地址', () => {
  assert.equal(resolveSearchUrl('bing'), 'https://www.bing.com/search?q=');
  // 默认必须是这台机器真能连通的：html.duckduckgo.com 从这里超时(000)，
  // 而关键词搜索是地址栏最常见的输入，默认连不上等于浏览器“不能用”。
  assert.equal(resolveSearchUrl(''), 'https://www.bing.com/search?q=');
  assert.equal(resolveSearchUrl('nonsense'), 'https://www.bing.com/search?q=');
  assert.equal(resolveSearchUrl('https://s.example/?q='), 'https://s.example/?q=');
});

test('checkTarget: 默认策略拒绝内网，放行公网', () => {
  const policy = policyFromEnv({});
  assert.deepEqual(checkTarget('http://127.0.0.1:9119/', policy), {
    ok: false,
    reason: 'private_address',
  });
  assert.equal(checkTarget('https://example.com/', policy).ok, true);
});

test('checkTarget: BROWSER_PROXY_ALLOW_PRIVATE=true 才能访问内网', () => {
  const policy = policyFromEnv({ BROWSER_PROXY_ALLOW_PRIVATE: 'true' });
  assert.equal(checkTarget('http://127.0.0.1:9119/', policy).ok, true);
  // 元数据地址仍然受 self/allowlist 之外的显式黑名单控制。
  const blocked = policyFromEnv({
    BROWSER_PROXY_ALLOW_PRIVATE: 'true',
    BROWSER_PROXY_BLOCKED_HOSTS: '169.254.169.254',
  });
  assert.deepEqual(checkTarget('http://169.254.169.254/latest/meta-data', blocked), {
    ok: false,
    reason: 'host_blocked',
  });
});

test('checkTarget: 白名单模式是"只允许这些"，父域命中', () => {
  const policy = policyFromEnv({ BROWSER_PROXY_ALLOWED_HOSTS: 'example.com, *.cdn.example.org' });
  assert.equal(checkTarget('https://example.com/a', policy).ok, true);
  assert.equal(checkTarget('https://sub.cdn.example.org/a', policy).ok, true);
  assert.deepEqual(checkTarget('https://evil.com/a', policy), {
    ok: false,
    reason: 'host_not_allowed',
  });
});

test('checkTarget: 拒绝指向自身来源，防止代理成环', () => {
  const policy = policyFromEnv({ BROWSER_PROXY_ALLOW_PRIVATE: 'true' });
  assert.deepEqual(checkTarget('http://127.0.0.1:3003/api/hermes/bootstrap', {
    ...policy,
    selfHost: '127.0.0.1:3003',
  }), { ok: false, reason: 'self_reference' });
});
