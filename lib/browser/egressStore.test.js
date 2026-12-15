import test from 'node:test';
import assert from 'node:assert/strict';
import {
  _resetForTests,
  clearEgress,
  egressFor,
  egressSessionCount,
  redact,
  setEgress,
  validateProxyUrl,
} from './egressStore.js';

test.afterEach(() => _resetForTests());

test('host:port 这种写法自动补 http://', () => {
  const ok = validateProxyUrl('127.0.0.1:7890');
  assert.equal(ok.ok, true);
  assert.equal(ok.proxy, 'http://127.0.0.1:7890');
});

test('https 代理保留 scheme', () => {
  assert.equal(validateProxyUrl('https://proxy.example:8443').proxy, 'https://proxy.example:8443');
});

test('路径之类的多余部分丢掉：undici 只要 origin', () => {
  assert.equal(validateProxyUrl('http://127.0.0.1:7890/some/path?x=1').proxy, 'http://127.0.0.1:7890');
});

test('SOCKS 直说用不了，而不是悄悄退回直连', () => {
  assert.equal(validateProxyUrl('socks5://127.0.0.1:1080').reason, 'proxy_scheme');
  assert.equal(validateProxyUrl('file:///etc/passwd').reason, 'proxy_scheme');
});

test('空值和垃圾输入不会变成“已设置”', () => {
  assert.equal(validateProxyUrl('   ').reason, 'proxy_empty');
  assert.equal(validateProxyUrl('http://').ok, false);
  assert.equal(validateProxyUrl('http://nonsense').ok, true);
  assert.equal(validateProxyUrl(`http://${'a'.repeat(600)}`).reason, 'proxy_too_long');
});

test('带账号密码的地址留得住，且不会被原样显示出去', () => {
  const ok = validateProxyUrl('http://user:pass@192.0.2.5:7890');
  assert.equal(ok.ok, true);
  assert.equal(ok.proxy, 'http://user:pass@192.0.2.5:7890');
  assert.equal(redact(ok.proxy), 'http://***:***@192.0.2.5:7890');
  assert.equal(redact('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
});

test('按会话存、按会话取，别的会话拿不到', () => {
  setEgress('s1', 'http://127.0.0.1:7890');
  setEgress('s2', 'http://127.0.0.1:8118');
  assert.equal(egressFor('s1'), 'http://127.0.0.1:7890');
  assert.equal(egressFor('s2'), 'http://127.0.0.1:8118');
  assert.equal(egressFor('s3'), null);
});

test('空值清除；清除后显示直连', () => {
  setEgress('s1', 'http://127.0.0.1:7890');
  assert.equal(setEgress('s1', '').proxy, null);
  assert.equal(egressFor('s1'), null);
  setEgress('s1', 'http://127.0.0.1:7890');
  clearEgress('s1');
  assert.equal(egressFor('s1'), null);
});

test('没有会话 id 就无处可存', () => {
  assert.equal(setEgress('', 'http://127.0.0.1:7890').reason, 'no_session');
});

test('坏地址不会被写进会话', () => {
  setEgress('s1', 'http://127.0.0.1:7890');
  const bad = setEgress('s1', 'socks5://127.0.0.1:1080');
  assert.equal(bad.ok, false);
  assert.equal(egressFor('s1'), 'http://127.0.0.1:7890');
});

test('会话数量有上限：不会被几千个标签页堆爆内存', () => {
  for (let i = 0; i < 120; i += 1) setEgress(`s${i}`, 'http://127.0.0.1:7890');
  assert.ok(egressSessionCount() <= 32, `实际 ${egressSessionCount()}`);
  assert.equal(egressFor('s119'), 'http://127.0.0.1:7890');
});
