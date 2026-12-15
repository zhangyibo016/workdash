import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANON_SESSION,
  PROXY_PREFIX,
  joinProxy,
  isProxyHref,
  normalizeSession,
  originToken,
  parseOriginToken,
  parseProxyRequest,
  decodeQuery,
  encodeQuery,
  reconstructTarget,
  sessionRoot,
  targetFromProxyHref,
  toProxyBase,
  toProxyPath,
} from './proxyPath.js';

const S = 's1';
const T = originToken('https://example.com');

test('originToken/parseOriginToken 往返：origin 是纯 ASCII，token 是路径安全字符', () => {
  const token = originToken('https://example.com');
  assert.match(token, /^[A-Za-z0-9_-]+$/);
  assert.equal(parseOriginToken(token), 'https://example.com');
  // 尾斜杠不该造出两个不同的 token：同一站点必须命中同一命名空间。
  assert.equal(originToken('https://example.com/'), token);
});

test('originToken: 端口与 http 都保留在 origin 里', () => {
  assert.equal(parseOriginToken(originToken('http://127.0.0.1:8080')), 'http://127.0.0.1:8080');
  assert.equal(parseOriginToken(originToken('https://example.com:8443')), 'https://example.com:8443');
});

test('parseOriginToken: 拒绝被篡改成"带路径/带凭证"的 origin', () => {
  assert.equal(parseOriginToken(originToken('https://example.com/evil')), null);
  assert.equal(parseOriginToken(originToken('https://a@example.com')), null);
  assert.equal(parseOriginToken(originToken('ftp://example.com')), null);
  // 非 base64url 字符（比如想塞 ../ 的路径穿越）直接拒。
  assert.equal(parseOriginToken('../../etc/passwd'), null);
  assert.equal(parseOriginToken('!!!'), null);
  assert.equal(parseOriginToken(undefined), null);
});

test('normalizeSession: 只收路径安全字符，其它退化成共享 jar', () => {
  assert.equal(normalizeSession('abc-1_2'), 'abc-1_2');
  assert.equal(normalizeSession('../etc'), ANON_SESSION);
  assert.equal(normalizeSession('a/b'), ANON_SESSION);
  assert.equal(normalizeSession(''), ANON_SESSION);
  assert.equal(normalizeSession(undefined), ANON_SESSION);
  assert.equal(normalizeSession('x'.repeat(41)), ANON_SESSION);
});

test('joinProxy: session/token/path 三段之间都有斜杠', () => {
  // base64url token 长度不固定，少一个斜杠就会把第一段路径并进 token，
  // 解出错误的域名。
  // 上游 query 走 `?wd=`（编码后的一个值）：边缘层会把 `?imageMogr2/a/b/1`
  // 这种“无值键”重新序列化，代理照原样转给上游就是图床的 400。
  assert.equal(joinProxy(S, T, '/docs/a.html', '?x=1'), `/api/browser/${S}/${T}/docs/a.html?wd=x%3D1`);
  assert.equal(joinProxy(S, T, 'docs/a.html'), `/api/browser/${S}/${T}/docs/a.html`);
  // 根路径不带尾斜杠：next start 会把 `<token>/` 308 到 `<token>`，
  // 保留它就等于每次访问站点根目录多一个来回。
  assert.equal(joinProxy(S, T), `/api/browser/${S}/${T}`);
});

test('目录地址的尾斜杠用 %2F 带走（字面斜杠会被 Next 的 308 吃掉，上游就 404）', () => {
  // 非根目录：斜杠转义带走，拨号前还原。Apple 的
  // /search-services/suggestions/defaultlinks/ 少一个斜杠就是 404。
  assert.equal(
    joinProxy(S, T, '/search-services/suggestions/defaultlinks/'),
    `/api/browser/${S}/${T}/search-services/suggestions/defaultlinks%2F`,
  );
  assert.equal(toProxyPath(S, 'https://example.com/newsroom/'), `/api/browser/${S}/${T}/newsroom%2F`);
  // 上游路径真的以 “%2F” 这三个字符结尾：多包一层，解码头尾才分得清。
  assert.equal(joinProxy(S, T, '/a%2F'), `/api/browser/${S}/${T}/a%252F`);
  // <base> 是例外：相对解析靠字面斜杠定位。
  assert.equal(toProxyBase(S, 'https://example.com/shop/buy'), `/api/browser/${S}/${T}/shop/`);
  assert.equal(toProxyBase(S, 'https://example.com/'), `/api/browser/${S}/${T}/`);
  // 往返：还原出来的必须是原样那条目录地址。
  const dir = parseProxyRequest(joinProxy(S, T, '/docs/guide/'));
  assert.equal(reconstructTarget(dir.origin, dir.pathname), 'https://example.com/docs/guide/');
  const lit = parseProxyRequest(joinProxy(S, T, '/a%2F'));
  assert.equal(reconstructTarget(lit.origin, lit.pathname), 'https://example.com/a%2F');
});

test('query 用 wd= 承载，往返必须逐字节还原（图床那种无值键是重点）', () => {
  const cases = [
    '',
    '?',
    '?a=1&b=2',
    '?q=%E4%B8%AD%E6%96%87&safe=1',
    // qiniu/阿里系图片处理参数：键里带斜杠、没有值，最容易被重新序列化
    '?imageMogr2/auto-orient/thumbnail/!564x360r/gravity/center/crop/564x360/format/webp/ignore-error/1',
    // `?a` 和 `?a=` 语义不同，编码后也不能混为一谈
    '?a',
    '?a=',
    '?url=https%3A%2F%2Fexample.com%2Fx&wd=not-this-one',
  ];
  for (const search of cases) {
    const path = joinProxy(S, T, '/p/img.png', search);
    const back = targetFromProxyHref(`http://127.0.0.1:3003${path}`);
    assert.equal(
      back.target,
      `https://example.com/p/img.png${search.replace(/^\?$/, '')}`,
      `往返坏了: ${search}`,
    );
  }
});

test('老书签里的原始 query 照样能用（wd 是可选的，不是强制的）', () => {
  assert.equal(
    targetFromProxyHref(`http://127.0.0.1:3003/api/browser/${S}/${T}/search?q=cat&x=1`).target,
    'https://example.com/search?q=cat&x=1',
  );
  // encodeQuery/decodeQuery 自己也要守住这条：非 wd 形态的查询串原样交回
  assert.equal(encodeQuery('?a=1'), '?wd=a%3D1');
  assert.equal(decodeQuery('?a=1'), '?a=1');
  assert.equal(decodeQuery(''), '');
});

test('toProxyBase: 永远以斜杠结尾，否则相对路径会解到 token 之外', () => {
  assert.equal(toProxyBase(S, 'https://example.com/docs/sub/index.html'), `/api/browser/${S}/${T}/docs/sub/`);
  assert.equal(toProxyBase(S, 'https://example.com'), `/api/browser/${S}/${T}/`);
  assert.equal(toProxyBase(S, 'https://example.com/'), `/api/browser/${S}/${T}/`);
});

test('toProxyPath: 保留上游 path 与 query', () => {
  const path = toProxyPath(S, 'https://example.com/docs/a.html?x=1&y=2');
  assert.ok(path.startsWith(PROXY_PREFIX), path);
  assert.equal(path, `/api/browser/${S}/${T}/docs/a.html?wd=x%3D1%26y%3D2`);
  // parseProxyRequest 只吃 pathname（路由那边传的是 URL#pathname，本来就不含
  // query），所以这里要先剥开再还原，还原时把 wd 解码回原始 query。
  const queryAt = path.indexOf('?');
  const parsed = parseProxyRequest(path.slice(0, queryAt));
  assert.equal(parsed.origin, 'https://example.com');
  assert.equal(parsed.session, S);
  assert.equal(parsed.pathname, '/docs/a.html');
  assert.equal(
    reconstructTarget(parsed.origin, parsed.pathname, decodeQuery(path.slice(queryAt))),
    'https://example.com/docs/a.html?x=1&y=2',
  );
});

test('toProxyBase: 落在文档所在目录，相对路径才解得对', () => {
  assert.equal(toProxyBase(S, 'https://example.com/docs/sub/index.html'), `/api/browser/${S}/${T}/docs/sub/`);
  assert.equal(toProxyBase(S, 'https://example.com'), `/api/browser/${S}/${T}/`);
  assert.equal(toProxyBase(S, 'https://example.com/'), `/api/browser/${S}/${T}/`);
});

test('parseProxyRequest: 段数不足 / 前缀不符 / token 坏 → null 而不是抛', () => {
  assert.equal(parseProxyRequest('/chat'), null);
  assert.equal(parseProxyRequest(`${PROXY_PREFIX}notbase64!!`), null);
  assert.equal(parseProxyRequest(`${PROXY_PREFIX}${S}/notbase64!!/a`), null);
  assert.equal(parseProxyRequest(undefined), null);
  // 只有 session 没有 token：也算无效。
  assert.equal(parseProxyRequest(`${PROXY_PREFIX}${S}/`), null);
});

test('parseProxyRequest: 路径穿越式 session 不会解析成任何目标', () => {
  // `..` 段的 session 会被换成共享 jar，但紧跟其后的 token 位就错位了，
  // 于是整体判 null（400），不会去连任何主机。
  assert.equal(parseProxyRequest(`${PROXY_PREFIX}../../etc/${T}/a.html`), null);
  // 合法 session 才解得出 origin 与路径。
  const ok = parseProxyRequest(`${PROXY_PREFIX}${ANON_SESSION}/${T}/a.html`);
  assert.equal(ok.session, ANON_SESSION);
  assert.equal(ok.origin, 'https://example.com');
});

test('reconstructTarget: 空路径补成 /，query 原样接上', () => {
  assert.equal(reconstructTarget('https://example.com', ''), 'https://example.com/');
  assert.equal(
    reconstructTarget('https://example.com', '/a/b', '?q=1'),
    'https://example.com/a/b?q=1',
  );
});

test('targetFromProxyHref: 从完整 href（含绝对形式与 query）还原上游地址', () => {
  const proxied = toProxyPath(S, 'https://example.com/img/pic.png?v=3');
  const back = targetFromProxyHref(`http://127.0.0.1:3003${proxied}`);
  assert.equal(back.session, S);
  assert.equal(back.target, 'https://example.com/img/pic.png?v=3');
  assert.equal(targetFromProxyHref('#frag'), null);
  assert.equal(targetFromProxyHref(null), null);
  // query 不能被算进 pathname，否则还原出来是 …png?v=3?v=3。
  assert.equal(targetFromProxyHref(proxied).target, 'https://example.com/img/pic.png?v=3');
});

test('isProxyHref / sessionRoot', () => {
  assert.equal(isProxyHref(toProxyPath(S, 'https://example.com/')), true);
  assert.equal(isProxyHref('https://example.com/img.png'), false);
  assert.equal(sessionRoot(S), '/api/browser/s1/');
  assert.equal(sessionRoot('../x'), `/api/browser/${ANON_SESSION}/`);
});
