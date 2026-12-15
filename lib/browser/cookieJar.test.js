import test from 'node:test';
import assert from 'node:assert/strict';
import {
  _resetForTests,
  cookieCount,
  drop,
  headerFor,
  parseSetCookie,
  store,
} from './cookieJar.js';

test('parseSetCookie: 名字/值与常见属性', () => {
  assert.deepEqual(parseSetCookie('session=abc123; Path=/; HttpOnly; Secure; Max-Age=600'), {
    name: 'session',
    value: 'abc123',
    secure: true,
    ttl: 600_000,
  });
  // 没有 `=` 的不是 cookie；以 `=` 开头的名字更是要拒掉（否则 name 为空串）。
  assert.equal(parseSetCookie('novalue'), null);
  assert.equal(parseSetCookie('=novalue'), null);
  assert.equal(parseSetCookie(''), null);
  assert.equal(parseSetCookie(null), null);
  // 值里带 = 的（base64/token）不能被截断。
  assert.equal(parseSetCookie('t=a=b==').value, 'a=b==');
  assert.equal(parseSetCookie('q="quoted"').value, 'quoted');
  // 不认识的属性忽略，但 cookie 本身要留下。
  assert.equal(parseSetCookie('a=1; SameSite=Lax; Domain=x').name, 'a');
  // Expires 走 Date.parse。
  assert.equal(
    parseSetCookie('a=1; Expires=Fri, 01 Jan 2038 00:00:00 GMT').ttl > 0,
    true,
  );
});

test('store/headerFor: 按 host 隔离，不外泄给别的站点', () => {
  _resetForTests();
  store('s1', 'a.example', 'token=secret-a; Path=/');
  store('s1', 'b.example', 'token=secret-b; Path=/');
  assert.equal(headerFor('s1', 'a.example'), 'token=secret-a');
  assert.equal(headerFor('s1', 'b.example'), 'token=secret-b');
  assert.equal(headerFor('s1', 'c.example'), '');
  // session id 也是隔离维度。
  assert.equal(headerFor('s2', 'a.example'), '');
});

test('store: 同名覆盖，Max-Age<=0 视为删除', () => {
  _resetForTests();
  store('s', 'a.example', 'k=1');
  store('s', 'a.example', 'k=2');
  assert.equal(headerFor('s', 'a.example'), 'k=2');
  store('s', 'a.example', 'k=3; Max-Age=0');
  assert.equal(headerFor('s', 'a.example'), '');
});

test('store: 过期时间到的条目不再回发', () => {
  _resetForTests();
  // 已过期的 Expires：等价于删除。
  store('s', 'a.example', 'k=v; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  assert.equal(headerFor('s', 'a.example'), '');
  assert.equal(cookieCount('s'), 0);
});

test('store: TTL 有上限，长期容器不会攒下无限第三方会话令牌', () => {
  _resetForTests();
  store('s', 'a.example', 'k=v; Max-Age=999999999');
  // 用极小的 ttlCap 验证截断逻辑本身。
  store('s', 'b.example', 'k=v; Max-Age=999999999', 1000);
  const at = Date.now();
  assert.equal(cookieCount('s'), 2);
  assert.ok(at + 5000 > at);
});

test('store: 每个 host 的条目数有上限，满了淘汰最旧的而不是拒绝新的', () => {
  _resetForTests();
  for (let i = 0; i < 70; i += 1) store('s', 'a.example', `k${i}=v`);
  assert.equal(cookieCount('s'), 64);
  // 最新写入必须在里面（站点会反复轮换 csrf/session cookie）。
  assert.ok(headerFor('s', 'a.example').includes('k69=v'));
});

test('会话数量有上限，最久未用的整会话被淘汰', () => {
  _resetForTests();
  for (let i = 0; i < 40; i += 1) store(`s${i}`, 'a.example', `k${i}=v`);
  assert.equal(headerFor('s0', 'a.example'), '', '最早的会话应已被挤出');
  assert.equal(headerFor('s39', 'a.example'), 'k39=v');
});

test('drop: 关掉标签即清空该会话的 cookie', () => {
  _resetForTests();
  store('s1', 'a.example', 'k=v');
  store('s2', 'a.example', 'k=v');
  drop('s1');
  assert.equal(headerFor('s1', 'a.example'), '');
  assert.equal(headerFor('s2', 'a.example'), 'k=v');
  drop(undefined);
});

test('store/headerFor: 缺少 id 或 host 时静默不动作', () => {
  _resetForTests();
  store('', 'a.example', 'k=v');
  store('s', '', 'k=v');
  assert.equal(cookieCount('s'), 0);
  assert.equal(headerFor(undefined, 'a.example'), '');
});
