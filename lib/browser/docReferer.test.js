import test from 'node:test';
import assert from 'node:assert/strict';
import { noteDocument, refererFor, sameSite, siteKey, _resetForTests } from './docReferer.js';

test.afterEach(() => _resetForTests());

test('同站判定按可注册域，不按后缀字符串', () => {
  assert.equal(sameSite('sspai.com', 'cdnfile.sspai.com'), true, 'CDN 子域就是本站的资源');
  assert.equal(sameSite('www.sspai.com', 'post.sspai.com'), true);
  assert.equal(sameSite('sspai.com', 'sspai.com.attacker.net'), false, '把域名拼在后面不能算同站');
  assert.equal(sameSite('evil-sspai.com', 'sspai.com'), false, '长得像也不算');
  assert.equal(sameSite('foo.co.uk', 'cdn.foo.co.uk'), true, '两段式公共后缀要多看一段');
  assert.equal(sameSite('a.co.uk', 'b.co.uk'), false, '同后缀的不同站点不能互认');
  assert.equal(sameSite('127.0.0.1', '127.0.0.1'), true);
  assert.equal(sameSite('db', 'db'), true, '单标签名各自比自身');
  assert.equal(sameSite('', 'x.com'), false);
  assert.equal(siteKey('A.SspAI.Com.'), 'sspai.com');
});

test('同站资源拿到完整地址（byteimg 这类图床要的就是这个）', () => {
  noteDocument('s1', 'https://sspai.com/post/1001');
  assert.equal(refererFor('s1', 'https://cdnfile.sspai.com/2026/10/6/a.jpeg'), 'https://sspai.com/post/1001');
  // 查询串是图床的裁剪参数，站点判定不受它影响
  assert.equal(
    refererFor('s1', 'https://cdnfile.sspai.com/a.jpeg?imageMogr2/thumbnail/!516x338r'),
    'https://sspai.com/post/1001',
  );
});

test('跨站只报 origin：默认策略就是这个，第三方猜不到打开的是哪一页', () => {
  noteDocument('s1', 'https://juejin.cn/post/7000000000000000000');
  // 图床在另一个可注册域上，但防盗链要的就是「来自 juejin.cn」这半句
  assert.equal(refererFor('s1', 'https://p1-juejin.byteimg.com/a.png'), 'https://juejin.cn/');
  assert.equal(refererFor('s1', 'https://cdn.jsdelivr.net/npm/x.js'), 'https://juejin.cn/');
  assert.ok(!refererFor('s1', 'https://google-analytics.com/g/collect').includes('post'), '不能带路径');
});

test('页面自己怎么说就怎么办（Referrer-Policy 八种取值）', () => {
  noteDocument('a', 'https://ex.com/deep/path?token=secret', 'no-referrer');
  assert.equal(refererFor('a', 'https://cdn.ex.com/x.png'), '', '说了不带就不带');

  noteDocument('b', 'https://ex.com/deep/path', 'same-origin');
  assert.equal(refererFor('b', 'https://cdn.ex.com/x.png'), 'https://ex.com/deep/path');
  assert.equal(refererFor('b', 'https://other.com/x.png'), '', '跨站一个字都不带');

  noteDocument('c', 'https://ex.com/deep/path', 'strict-origin');
  assert.equal(refererFor('c', 'https://cdn.ex.com/x.png'), 'https://ex.com/', '同站也只给 origin');
  assert.equal(refererFor('c', 'https://other.com/x.png'), '');

  noteDocument('d', 'https://ex.com/deep/path', 'origin');
  assert.equal(refererFor('d', 'https://cdn.ex.com/x.png'), 'https://ex.com/');

  noteDocument('e', 'https://ex.com/deep/path', 'no-referrer-when-downgrade');
  assert.equal(refererFor('e', 'https://other.com/x.png'), 'https://ex.com/deep/path', '老策略跨站给全址');

  noteDocument('f', 'https://ex.com/deep/path', 'unsafe-url');
  assert.equal(refererFor('f', 'https://other.com/x.png'), 'https://ex.com/deep/path');

  noteDocument('g', 'https://ex.com/deep/path', 'origin-when-cross-origin');
  assert.equal(refererFor('g', 'https://other.com/x.png'), 'https://ex.com/', '名字即语义');

  noteDocument('h', 'https://ex.com/deep/path', 'not-a-policy, strict-origin-when-cross-origin');
  assert.equal(refererFor('h', 'https://cdn.ex.com/x.png'), 'https://ex.com/deep/path', '取最后一个候选');
});

test('https 的页面不会把地址带进 http（strict 系降级即沉默）', () => {
  noteDocument('i', 'https://ex.com/deep/path', 'strict-origin-when-cross-origin');
  assert.equal(refererFor('i', 'http://cdn.ex.com/x.png'), '');
  assert.equal(refererFor('i', 'http://other.com/x.png'), '');
  noteDocument('j', 'https://ex.com/deep/path', 'no-referrer-when-downgrade');
  assert.equal(refererFor('j', 'http://cdn.ex.com/x.png'), '', '不带 strict 也一样降级沉默');
});

test('会话之间互不相通，没记过文档就没有 Referer', () => {
  noteDocument('s1', 'https://sspai.com/post/1001');
  assert.equal(refererFor('s2', 'https://cdnfile.sspai.com/a.jpeg'), '', '别的标签页不能借用');
  assert.equal(refererFor('s1', 'https://juejin.cn/'), 'https://sspai.com/', '跨站只报 origin');
  assert.equal(refererFor('', 'https://sspai.com/a'), '', '没有会话号就没有出处');
});

test('坏的目标地址不产出 Referer', () => {
  noteDocument('s1', 'https://sspai.com/post/1001');
  assert.equal(refererFor('s1', 'not a url'), '');
  assert.equal(refererFor('s1', 'javascript:alert(1)'), '');
  assert.equal(refererFor('s1', 'ftp://sspai.com/a'), '');
});

test('记住的是文档地址本身，坏的输入不改变已有记录', () => {
  noteDocument('s1', 'https://sspai.com/a?b=1');
  noteDocument('s1', 'not a url');
  assert.equal(refererFor('s1', 'https://sspai.com/b'), 'https://sspai.com/a?b=1');
  noteDocument('s1', 'javascript:alert(1)');
  assert.equal(refererFor('s1', 'https://sspai.com/b'), 'https://sspai.com/a?b=1');
  noteDocument('', 'https://sspai.com/c');
});

test('换页之后引用新页，会话数有上限', () => {
  noteDocument('s1', 'https://sspai.com/first');
  noteDocument('s1', 'https://sspai.com/second');
  assert.equal(refererFor('s1', 'https://cdnfile.sspai.com/x.js'), 'https://sspai.com/second');
  for (let i = 0; i < 260; i += 1) noteDocument(`sess-${i}`, 'https://example.com/');
  assert.ok(refererFor('sess-259', 'https://example.com/y') !== '');
  assert.equal(refererFor('s1', 'https://example.com/y'), '', '最早的记录要被挤掉');
});
