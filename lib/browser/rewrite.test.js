import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildRewriteContext, rewriteCssUrls, rewriteHtml, toProxied } from './rewrite.js';
import { decodeQuery, originToken } from './proxyPath.js';

const SELF = 'http://127.0.0.1:3003';
const S = 's1';
const ctx = (doc) => buildRewriteContext(S, doc, SELF);
const T = originToken('https://example.com');
const ROOT = `/api/browser/${S}/${T}`;

test('buildRewriteContext: base 落在文档目录，token 与 path 之间有斜杠', () => {
  const c = ctx('https://example.com/docs/index.html');
  assert.equal(c.origin, 'https://example.com');
  assert.equal(c.token, T);
  assert.equal(c.session, S);
  assert.equal(c.base, `${ROOT}/docs/`);
  // 缺了那个斜杠，base64 token 会把第一段路径吞掉，域名解错。
  assert.ok(!/p\/[A-Za-z0-9_-]+docs\//.test(c.base));
});

test('buildRewriteContext: 非法 session 退化成共享 jar，路径里不会注入 ../', () => {
  const c = ctx('https://example.com/');
  const bad = buildRewriteContext('../evil', 'https://example.com/', SELF);
  assert.equal(bad.session, 'shared');
  assert.ok(bad.base.startsWith('/api/browser/shared/'), bad.base);
  assert.ok(!c.base.includes('..'));
});

test('toProxied: 绝对与根相对改写，普通相对留给 <base>', () => {
  const c = ctx('https://example.com/docs/index.html');
  assert.equal(toProxied('https://example.com/a/b.css', c), `${ROOT}/a/b.css`);
  // 根相对必须按上游 origin 解，否则打到工作台自己的 /a。
  assert.equal(toProxied('/a/b.css', c), `${ROOT}/a/b.css`);
  assert.equal(
    toProxied('//cdn.example.org/x.js', c),
    `/api/browser/${S}/${originToken('https://cdn.example.org')}/x.js`,
  );
  assert.equal(toProxied('img/a.png', c), null);
  assert.equal(toProxied('./a.png', c), null);
  assert.equal(toProxied('?page=2', c), null);
});

test('toProxied: query 保留，非 http 协议与锚点不动', () => {
  const c = ctx('https://example.com/');
  // query 以一个编码值搭 `wd=` 的便车（见 proxyPath.encodeQuery）：`%20` 变成
  // `%2520` 是对的，解码回来还是 `%20`，而原样放在 URL 上会被边缘层改写。
  assert.equal(toProxied('https://example.com/s?q=a%20b', c), `${ROOT}/s?wd=q%3Da%2520b`);
  assert.equal(decodeQuery('?wd=q%3Da%2520b'), '?q=a%20b', '解码要回到上游原本那条');
  for (const skip of ['#top', 'mailto:a@b.c', 'tel:123', 'javascript:alert(1)', 'data:image/png;base64,x']) {
    assert.equal(toProxied(skip, c), null, skip);
  }
});

test('toProxied: 指回工作台自身的绝对地址不进代理', () => {
  const c = ctx('https://example.com/');
  // 上游页面里出现本域链接（被劫持或配置失误时可能发生），
  // 走代理就等于带着工作台 cookie 再进一次本应用。
  assert.equal(toProxied(`${SELF}/api/hermes/bootstrap`, c), null);
});

test('rewriteHtml: 注入 <base> 与 shim，且不动 script 正文', () => {
  const html =
    '<html><head><title>t</title></head><body>' +
    '<a href="/docs/next.html">n</a><img src="img/a.png">' +
    "<script>var s = 'src=\"https://evil.com/x\"';</script>" +
    '</body></html>';
  const out = rewriteHtml(html, ctx('https://example.com/docs/index.html'));
  assert.ok(out.includes(`<base href="${ROOT}/docs/">`), out.slice(0, 300));
  assert.ok(out.includes('window.__wdProxy'), 'shim 未注入');
  assert.ok(out.includes(`href="${ROOT}/docs/next.html"`));
  assert.ok(out.includes('src="img/a.png"'), '相对路径应留给 <base>');
  // script 正文里那个 src= 是字符串字面量，改了就把页面 JS 改坏了。
  assert.ok(out.includes(`var s = 'src="https://evil.com/x"';`), out);
});

test('rewriteHtml: shim 里的前缀带 session，不能拿去够到别的标签', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/'));
  assert.ok(out.includes(`var P="/api/browser/${S}/"`), out.slice(out.indexOf('use strict'), out.indexOf('use strict') + 120));
});

test('rewriteHtml: 内联 style 里的 url() 也进代理（SSR 背景图解析时就发请求）', () => {
  const out = rewriteHtml(
    '<html><head></head><body>' +
      '<div style="background-image:url(https://cdn-static.sspai.com/ui/badge/x.png);color:red"></div>' +
      "<div style='background:url(\"//img.mautianyu.cn/a.webp\") no-repeat'></div>" +
      '<div style="background:url(photos/pic.png)"></div>' +
      '</body></html>',
    ctx('https://sspai.com/post/1'),
  );
  assert.ok(
    out.includes(`url(/api/browser/${S}/${originToken('https://cdn-static.sspai.com')}/ui/badge/x.png)`),
    `外部背景图没搬进来: ${out.slice(out.indexOf('background-image'), 200)}`,
  );
  // 协议相对按上游那页的方案补全（这里是 https 的帖子）
  assert.ok(out.includes(`url(/api/browser/${S}/${originToken('https://img.mautianyu.cn')}/a.webp)`));
  // 相对值交给 <base>，别乱动
  assert.ok(out.includes('url(photos/pic.png)'), '相对 url 应由 <base> 解析');
  // 其他声明不受影响
  assert.ok(out.includes('color:red'));
});

test('rewriteHtml: 剥掉 integrity / crossorigin（改写后的字节永远对不上 SRI）', () => {
  const html =
    '<html><head><link rel="stylesheet" href="https://example.com/a.css" integrity="sha384-abc" crossorigin="anonymous"></head><body></body></html>';
  const out = rewriteHtml(html, ctx('https://example.com/a'));
  assert.ok(!out.includes('integrity'), out);
  assert.ok(!out.includes('crossorigin'), out);
  assert.ok(out.includes(`href="${ROOT}/a.css"`));
});

test('rewriteHtml: <meta http-equiv> 的 CSP/XFO 删除，refresh 改指代理', () => {
  const html =
    '<html><head>' +
    '<meta http-equiv="Content-Security-Policy" content="frame-ancestors none">' +
    '<meta http-equiv="X-Frame-Options" content="DENY">' +
    '<meta http-equiv="refresh" content="5;url=/next">' +
    '</head><body></body></html>';
  const out = rewriteHtml(html, ctx('https://example.com/'));
  assert.ok(!/Content-Security-Policy/i.test(out), out);
  assert.ok(!/X-Frame-Options/i.test(out), out);
  // refresh 的目标在 content="5;url=…" 里，改写后不带引号。
  assert.ok(out.includes(`url=${ROOT}/next`), out);
});

test('rewriteHtml: srcset 逐个候选改写，描述符保留', () => {
  const html =
    '<html><head></head><body><img srcset="https://example.com/a-1x.png 1x, a-2x.png 2x" sizes="100vw"></body></html>';
  const out = rewriteHtml(html, ctx('https://example.com/'));
  assert.ok(out.includes(`${ROOT}/a-1x.png 1x, a-2x.png 2x`), out);
});

test('rewriteHtml: 无 <head>/<html> 的片段也补 base', () => {
  const out = rewriteHtml('<p>hi</p>', ctx('https://example.com/'));
  assert.ok(out.startsWith('<head>'), out.slice(0, 80));
  assert.ok(out.includes(`base href="${ROOT}/"`));
});

test('rewriteHtml: 空输入与非字符串原样返回', () => {
  const c = ctx('https://example.com/');
  assert.equal(rewriteHtml('', c), '');
  assert.equal(rewriteHtml(undefined, c), undefined);
});

test('rewriteHtml: navigator.sendBeacon 也进代理（B 站埋点/心跳走这条腿）', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://www.bilibili.com/video/BV1/'));
  const shim = out.match(/<script>([\s\S]*?)<\/script>/)[1];
  const sent = [];
  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    location: { origin: 'http://127.0.0.1:3003' },
    document: { addEventListener: () => {}, querySelector: () => null },
    console,
  };
  context.window = {
    parent: null,
    location: context.location,
    navigator: {
      sendBeacon(url, data) {
        sent.push([url, data]);
        return true;
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(shim, context);

  const TOK = originToken('https://data.bilibili.com');
  const ok = context.window.navigator.sendBeacon('https://data.bilibili.com/log/web?abc=1', 'payload');
  assert.equal(ok, true, '返回值要照原样还给页面');
  assert.equal(sent[0][0], `/api/browser/${S}/${TOK}/log/web?wd=abc%3D1`, sent[0][0]);
  assert.equal(sent[0][1], 'payload', '请求体不能丢');
  // 非字符串（Blob/URL 对象）原样传，不硬解析。
  const u = { href: 'https://data.bilibili.com/x' };
  context.window.navigator.sendBeacon(u, 'b');
  assert.equal(sent[1][0], u);
});

test('rewriteHtml: 注入的 shim 能解析，并且映射逻辑真的生效', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/docs/a.html'));
  // Grab the injected script by position, not by shape: asserting on `((){` vs
  // `(function(){` is exactly the thing that broke, so the test must not encode it.
  const shim = out.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(shim && shim[1].includes('__wdProxy'), 'shim 没注入');

  // 一个语法错误（历史上是单引号字符串里 `\/` 塌成 `/`，发出非法正则）会让整段
  // shim 抛 SyntaxError：静态页面照样显示，但所有 XHR/fetch/表单的 URL 改写全废。
  // 所以这里真的把发出去的代码拿去解析并执行一遍。
  const handlers = {};
  const opened = [];
  const posted = [];
  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    location: { origin: 'http://127.0.0.1:3003' },
    document: {
      addEventListener(type, fn) {
        handlers[type] = fn;
      },
      querySelector: () => null,
    },
    console,
  };
  context.window = {
    // 有工具栏的情况：parent 收得到消息。若 parent === window（页面被直接在浏览器
    // 里打开），只能退回真实弹窗。
    parent: { postMessage: (msg) => posted.push(msg) },
    frames: {},
    location: context.location,
    open: (url) => {
      opened.push(url);
      return null;
    },
  };
  vm.createContext(context);
  // shim[1] is the whole IIFE, so it runs as-is.
  vm.runInContext(shim[1], context);

  const proxy = context.window.__wdProxy;
  assert.equal(proxy.prefix, '/api/browser/s1/');
  assert.equal(proxy.map('/foo.js'), `/api/browser/${S}/${T}/foo.js`);
  assert.equal(proxy.map('https://cdn.example.org/x.png'), `/api/browser/${S}/${originToken('https://cdn.example.org')}/x.png`);
  assert.equal(proxy.map('rel/x.png'), 'rel/x.png', '相对值交给 <base>');
  assert.equal(proxy.map(`${SELF}/api/hermes/bootstrap`), `${SELF}/api/hermes/bootstrap`);

  // 脚本运行时造的 <a>：markup 那一遍早就过去了，只能在点击真正发生之前拦下来。
  assert.ok(typeof handlers.click === 'function', 'shim 没监听 click');
  const clicked = {
    target: {
      closest: (sel) => (sel === 'a,area' ? clicked.anchor : null),
    },
    anchor: makeAnchor('https://www.iana.org/domains/example'),
  };
  handlers.click(clicked);
  assert.equal(clicked.anchor.href, `/api/browser/${S}/${originToken('https://www.iana.org')}/domains/example`);

  // 已经在命名空间里的、以及相对/非 http 的链接，必须原样放过。
  const already = makeAnchor(`/api/browser/${S}/${T}/already`);
  handlers.click({ target: { closest: () => already }, anchor: already });
  assert.equal(already.href, `/api/browser/${S}/${T}/already`);
  const relative = makeAnchor('next.html');
  handlers.click({ target: { closest: () => relative }, anchor: relative });
  assert.equal(relative.href, 'next.html');
  const mailto = makeAnchor('mailto:someone@example.com');
  handlers.click({ target: { closest: () => mailto }, anchor: mailto });
  assert.equal(mailto.href, 'mailto:someone@example.com');

  // 没有 href 的（按钮样式的 <a>）不能抛，页面自己的处理器还要继续跑。
  handlers.click({ target: { closest: () => makeAnchor(null) }, anchor: null });
  handlers.click({ target: {} });
  handlers.click({});

  // target="_blank" 不能把用户丢到系统浏览器里（搜索结果几乎都是 _blank）：
  // 必须 preventDefault 并请求工具栏开一个新内建标签，URL 仍是代理地址。
  const iana = `/api/browser/${S}/${originToken('https://www.iana.org')}/domains/example`;
  let prevented = 0;
  const blank = makeAnchor('https://www.iana.org/domains/example');
  blank.target = '_blank';
  handlers.click({ target: { closest: () => blank }, anchor: blank, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1, '_blank 链接没被拦下');
  assert.equal(blank.href, iana);
  // 只比字段值：vm 里造的对象跨 realm，和主 realm 的字面量永不为 reference-equal。
  assert.deepEqual(
    posted.filter((m) => m.type === 'workdash.browser.openTab').map((m) => m.href),
    [iana],
  );

  // _top / _parent：沙箱本来就禁止导航顶层，拦下来留在本页反而能用。
  const top = makeAnchor('https://www.iana.org/other');
  top.target = '_top';
  handlers.click({ target: { closest: () => top }, anchor: top, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 2);
  assert.equal(context.window.location.href, iana.replace('/domains/example', '/other'), '应在本帧内跳转');

  // 指向页面内已存在框架的 target 不拦（那是站内嵌套，不逃逸）。
  context.window.frames.inpage = {};
  const named = makeAnchor('https://www.iana.org/domains/example');
  named.target = 'inpage';
  handlers.click({ target: { closest: () => named }, anchor: named, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 2, '已存在的具名框架不该被拦');

  // window.open 同样进内建标签，而不是弹出真窗口。
  posted.length = 0;
  const w1 = context.window.open('https://www.iana.org/domains/example');
  const w2 = context.window.open('/rel');
  assert.equal(posted.length, 2);
  assert.equal(posted[0].href, iana);
  assert.equal(posted[1].href, `/api/browser/${S}/${T}/rel`);
  assert.equal(opened.length, 0, '有工具栏时不该弹真窗口');

  // 但返回值不能是 null：登录/广告脚本的常见写法是
  // `var w=window.open(...); setInterval(function(){ if(w.closed){重试} })`，
  // 拿到 null 就抛 TypeError 或判定“被拦截”，于是每隔几百毫秒再开一次 ——
  // 用户在工具栏里看到的就是“自动跳无数个标签页”。
  for (const w of [w1, w2]) {
    assert.equal(typeof w, 'object', '要返回一个可轮询的替身');
    assert.equal(w.closed, false);
    w.focus();
    w.blur();
    w.postMessage({});
    assert.equal(typeof w.location.href, 'string');
    w.document.write('x');
    w.close();
    assert.equal(w.closed, true, 'close() 要能被轮询方观察到');
  }
  assert.equal(w1.location.href, iana, '替身的 location 要指向被打开的那条地址');

  // 非字符串参数原样转给原生 open。
  const notAString = { url: 'x' };
  context.window.open(notAString);
  assert.equal(opened[0], notAString);

  // 代理页被直接在浏览器里打开时没有工具栏（parent === window），那时必须真的
  // 开窗，否则点链接什么都不发生。
  context.window.parent = context.window;
  posted.length = 0;
  opened.length = 1;
  const orphan = makeAnchor('https://www.iana.org/domains/example', '_blank');
  handlers.click({ target: { closest: () => orphan }, anchor: orphan, preventDefault: () => {} });
  assert.equal(posted.length, 0, '没有工具栏时不该发消息');
  assert.equal(opened[1], iana, '应回退到原生弹窗，且仍是代理地址');

  // 回到有工具栏的情形，补两条边界：
  context.window.parent = { postMessage: (msg) => posted.push(msg) };
  prevented = 0;

  // `mailto:`/`tel:`/`javascript:` 不在我们的命名空间里，也不该在面板里“打开”：
  // 那是浏览器自己的事（开邮件客户端），拦下来只会得到一个错误页。
  for (const scheme of ['mailto:me@example.com', 'tel:+8613800000000', 'javascript:void(0)']) {
    const odd = makeAnchor(scheme, '_blank');
    handlers.click({
      target: { closest: () => odd },
      anchor: odd,
      preventDefault: () => { prevented += 1; },
    });
    assert.equal(odd.href, scheme, `${scheme} 不该被改写`);
  }
  assert.equal(prevented, 0, '非代理地址不拦');
  assert.equal(posted.length, 0, '非代理地址不该请求开新标签');

  // 普通链接按住 Ctrl/Cmd 点 = “新标签打开”，那层意思得留在应用内实现，
  // 否则真窗口一开就彻底离开面板了。
  for (const mod of ['ctrlKey', 'metaKey', 'shiftKey']) {
    posted.length = 0;
    const link = makeAnchor('https://www.iana.org/domains/example');
    handlers.click({
      target: { closest: () => link },
      anchor: link,
      preventDefault: () => { prevented += 1; },
      [mod]: true,
    });
    assert.equal(posted.length, 1, `${mod} 点击应请求开内建标签`);
    assert.equal(posted[0].href, iana);
  }
  assert.equal(prevented, 3);

  // 不按住任何东西、也没写 target：原生在本帧内跳，一个字都不拦。
  posted.length = 0;
  prevented = 0;
  const plain = makeAnchor('https://www.iana.org/plain');
  handlers.click({ target: { closest: () => plain }, anchor: plain, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 0, '普通左键不该被拦');
  assert.equal(posted.length, 0);
  assert.equal(plain.href, `/api/browser/${S}/${originToken('https://www.iana.org')}/plain`, '但仍要改写进命名空间');
});

// 具名属性要按名字返回：shim 除了 href 还会读 target，否则 target 检查永远拿到
// href，测不出真行为。
function makeAnchor(href, target = '') {
  const el = {
    href,
    target,
    getAttribute(name) {
      return name === 'href' ? el.href : el[name] || null;
    },
    setAttribute(name, value) {
      el[name] = value;
    },
  };
  return el;
}

test('rewriteHtml: shim 包住 JS 赋值的 src/href，图片视频不再绕开代理直连 CDN', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/docs/a.html'));
  const shim = out.match(/<script>([\s\S]*?)<\/script>/)[1];
  const observed = [];
  const callbacks = [];
  const observerStub = function Ob(cb) {
    callbacks.push(cb);
    this.observe = (target, options) => observed.push({ target, options });
  };
  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    MutationObserver: observerStub,
    location: { origin: 'http://127.0.0.1:3003' },
    document: {
      addEventListener: () => {},
      querySelector: () => null,
      documentElement: { nodeType: 1 },
    },
    console,
  };
  // 真实浏览器里这些 setter 在原型上；stub 成同样形状，测的就是“包一层”这件事本身。
  const protoWith = (key) => {
    const proto = {};
    let stored = '';
    Object.defineProperty(proto, key, {
      enumerable: true,
      configurable: true,
      get() {
        return stored;
      },
      set(v) {
        stored = v;
      },
    });
    proto.__read = () => stored;
    return proto;
  };
  const imgProto = protoWith('src');
  const linkProto = protoWith('href');
  context.window = {
    parent: null,
    location: context.location,
    MutationObserver: observerStub,
    HTMLScriptElement: { prototype: protoWith('src') },
    HTMLLinkElement: { prototype: linkProto },
    HTMLImageElement: { prototype: imgProto },
  };
  vm.createContext(context);
  vm.runInContext(shim, context);

  const img = Object.create(imgProto);
  // 协议相对 + 根相对：这两种是逃逸的主力。`<base>` 对属性赋值无效，
  // 而根相对 `/x.png` 会打到我们自己的面板上（404），必须由 shim 搬回命名空间。
  img.src = '//p9-xt-new-sign.byteimg.com/img/a.png';
  assert.equal(
    img.__read(),
    `/api/browser/${S}/${originToken('https://p9-xt-new-sign.byteimg.com')}/img/a.png`,
    '协议相对地址应按上游方案补全并进代理',
  );
  const rootRel = Object.create(imgProto);
  rootRel.src = '/assets/b.png';
  assert.equal(rootRel.__read(), `/api/browser/${S}/${T}/assets/b.png`);

  const rel = Object.create(imgProto);
  rel.src = 'pics/c.png';
  assert.equal(rel.__read(), 'pics/c.png', '相对值交给 <base>');
  const blob = Object.create(imgProto);
  blob.src = 'blob:https://example.com/xyz';
  assert.equal(blob.src, 'blob:https://example.com/xyz', 'blob 是帧内同源，不该动');

  const link = Object.create(linkProto);
  link.href = '//cdn.jsdelivr.net/npm/x/dist/x.css';
  assert.equal(
    link.__read(),
    `/api/browser/${S}/${originToken('https://cdn.jsdelivr.net')}/npm/x/dist/x.css`,
  );

  // MutationObserver：observe 必须挂上，且插入节点/属性变更都会改写。
  assert.equal(observed.length, 1);
  assert.equal(observed[0].options.attributes, true);
  assert.ok(observed[0].options.attributeFilter.includes('data-src'), '懒加载属性要监听');
  assert.equal(callbacks.length, 1);
  const inserted = {
    nodeType: 1,
    attrs: { src: '//at.alicdn.com/t/a.js' },
    getAttribute(n) {
      return this.attrs[n] ?? null;
    },
    setAttribute(n, v) {
      this.attrs[n] = v;
    },
    querySelectorAll: () => [],
  };
  callbacks[0]([{ type: 'childList', addedNodes: [inserted] }]);
  assert.equal(
    inserted.attrs.src,
    `/api/browser/${S}/${originToken('https://at.alicdn.com')}/t/a.js`,
  );

  // 上游那页本身是 http 时，省略协议要补成 http —— 判据是站点，不是我们的面板。
  const httpOut = rewriteHtml('<html><head></head><body></body></html>', ctx('http://example.com/a.html'));
  const httpCtx = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    location: { origin: 'http://127.0.0.1:3003' },
    document: { addEventListener: () => {}, querySelector: () => null, documentElement: {} },
    console,
  };
  httpCtx.window = { parent: null, location: httpCtx.location, open: () => null };
  vm.createContext(httpCtx);
  vm.runInContext(httpOut.match(/<script>([\s\S]*?)<\/script>/)[1], httpCtx);
  assert.equal(
    httpCtx.window.__wdProxy.map('//img.example.net/1.jpg'),
    `/api/browser/${S}/${originToken('http://img.example.net')}/1.jpg`,
  );
});

test('rewriteHtml: srcset 的 IDL 赋值按候选逐个映射（apple.com 首页整版图片的回归）', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://www.apple.com/'));
  const shim = out.match(/<script>([\s\S]*?)<\/script>/)[1];

  // 真浏览器里 source.srcset 是个 accessor，值形如
  // "/v/homepage/images/a/x_medium.jpg,/v/homepage/images/a/x_medium_2x.jpg 2x"
  // —— 逗号后面没有空格。整串走 m() 会被 new URL 当成一条路径吞掉。
  const stored = {};
  function SourceStub() {}
  Object.defineProperty(SourceStub.prototype, 'srcset', {
    configurable: true,
    enumerable: true,
    get() {
      return stored.srcset || '';
    },
    set(v) {
      stored.srcset = v;
    },
  });
  function ImageStub() {}
  Object.defineProperty(ImageStub.prototype, 'srcset', {
    configurable: true,
    enumerable: true,
    get() {
      return stored.imgSrcset || '';
    },
    set(v) {
      stored.imgSrcset = v;
    },
  });

  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    location: { origin: 'http://127.0.0.1:3003' },
    document: { addEventListener: () => {}, querySelector: () => null },
    console,
  };
  context.window = { parent: null, location: context.location, HTMLSourceElement: SourceStub, HTMLImageElement: ImageStub };
  vm.createContext(context);
  vm.runInContext(shim, context);

  const TOK = originToken('https://www.apple.com');
  const src = Object.create(SourceStub.prototype);
  src.srcset = '/v/homepage/images/iphone-18-pro/a/hero_medium.jpg,/v/homepage/images/iphone-18-pro/a/hero_medium_2x.jpg 2x';
  const parts = stored.srcset.split(', ');
  assert.equal(parts.length, 2, `候选被粘成一条了: ${stored.srcset}`);
  assert.equal(parts[0], `/api/browser/s1/${TOK}/v/homepage/images/iphone-18-pro/a/hero_medium.jpg`);
  assert.equal(parts[1], `/api/browser/s1/${TOK}/v/homepage/images/iphone-18-pro/a/hero_medium_2x.jpg 2x`);

  // 带空格分隔、绝对地址、单候选，同样各自成一条。
  const img = Object.create(ImageStub.prototype);
  img.srcset = 'https://www.apple.com/a.jpg 1x, https://www.apple.com/b.jpg 2x';
  assert.equal(
    stored.imgSrcset,
    `/api/browser/s1/${TOK}/a.jpg 1x, /api/browser/s1/${TOK}/b.jpg 2x`,
    stored.imgSrcset,
  );
  // 逗号后面紧跟非空白字符时，浏览器把它当作 URL 的一部分（srcset 的解析规则），
  // 所以合并候选必须用 ", "：这条就是 apple.com 首页图片 404 的根因。
  assert.ok(!/[0-9a-zA-Z%],[^ ]/.test(stored.imgSrcset), `候选之间有裸逗号: ${stored.imgSrcset}`);
  img.srcset = '/only.png';
  assert.equal(stored.imgSrcset, `/api/browser/s1/${TOK}/only.png`, '单候选也要照常映射');

  // 幂等：已经是代理地址的列表不重复套。
  const once = stored.srcset;
  src.srcset = once;
  assert.equal(stored.srcset, once, '改写要幂等');
});

test('rewriteHtml: shim 的 j() 把目录地址的尾斜杠转义带走（根目录反过来不留斜杠）', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/docs/a.html'));
  const shim = out.match(/<script>([\s\S]*?)<\/script>/)[1];
  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    location: { origin: 'http://127.0.0.1:3003' },
    document: { addEventListener: () => {}, querySelector: () => null },
    console,
  };
  context.window = { parent: null, location: context.location };
  vm.createContext(context);
  vm.runInContext(shim, context);
  const proxy = context.window.__wdProxy;

  // 目录接口：少一个斜杠上游就 404，所以带着 %2F 走，代理侧再还原。
  assert.equal(
    proxy.map('/search-services/suggestions/defaultlinks/'),
    `/api/browser/${S}/${T}/search-services/suggestions/defaultlinks%2F`,
  );
  assert.equal(proxy.map('https://example.com/newsroom/'), `/api/browser/${S}/${T}/newsroom%2F`);
  // 站点根：反过来不留斜杠，免得每次根导航都吃一次 308。
  assert.equal(proxy.map('https://example.com/'), `/api/browser/${S}/${T}`);
  assert.equal(proxy.map('/'), `/api/browser/${S}/${T}`);
  // 已经在代理命名空间里的地址不重复加工。
  assert.equal(proxy.map(`/api/browser/${S}/${T}/newsroom%2F`), `/api/browser/${S}/${T}/newsroom%2F`);
});

test('rewriteHtml: setAttribute 写外部地址时在同步那一刻就被改写（观察器太晚）', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/'));
  const shim = out.match(/<script>([\s\S]*?)<\/script>/)[1];

  // setAttribute 一旦被子弹时间线调用，浏览器立刻发请求；观察器是微任务，晚了一步。
  const attrs = {};
  function ElementStub() {}
  ElementStub.prototype.setAttribute = function (n, v) {
    attrs[String(n).toLowerCase()] = v;
  };
  ElementStub.prototype.getAttribute = function (n) {
    const k = String(n).toLowerCase();
    return k in attrs ? attrs[k] : null;
  };
  ElementStub.prototype.setAttributeNS = function (ns, n, v) {
    attrs[`${ns}|${n}`] = v;
  };

  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    MutationObserver: function () {
      this.observe = () => {};
    },
    location: { origin: 'http://127.0.0.1:3003' },
    document: { addEventListener: () => {}, querySelector: () => null, documentElement: { nodeType: 1 } },
    console,
  };
  context.window = { parent: null, location: context.location, MutationObserver: context.MutationObserver, Element: ElementStub };
  vm.createContext(context);
  vm.runInContext(shim, context);

  const CDN = originToken('https://cdnfile.sspai.com');
  const el = Object.create(ElementStub.prototype);

  el.setAttribute('src', 'https://cdnfile.sspai.com/a.jpeg');
  assert.equal(attrs.src, `/api/browser/${S}/${CDN}/a.jpeg`, 'src 要在赋值这一刻就进代理');

  // 幂等：已经是代理地址的不能再套一层。
  el.setAttribute('src', attrs.src);
  assert.equal(attrs.src, `/api/browser/${S}/${CDN}/a.jpeg`, '改写要幂等');

  // srcset 是候选列表：逐个地址搬，描述符留着。
  el.setAttribute('srcset', 'https://cdnfile.sspai.com/1x.png 1x, //cdnfile.sspai.com/2x.png 2x');
  assert.equal(
    attrs.srcset,
    `/api/browser/${S}/${CDN}/1x.png 1x, /api/browser/${S}/${CDN}/2x.png 2x`,
    `srcset 改写不对: ${attrs.srcset}`,
  );

  // style 属性里的 url()。
  el.setAttribute('style', 'background:url(//cdnfile.sspai.com/bg.png)');
  assert.equal(attrs.style, `background:url(/api/browser/${S}/${CDN}/bg.png)`);

  // 普通属性一个字都不动。
  el.setAttribute('class', 'card http-x');
  assert.equal(attrs.class, 'card http-x', 'class 不该被当成 URL');

  // SVG 的命名空间版 setter。
  el.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', 'https://cdnfile.sspai.com/i.svg');
  assert.equal(
    attrs['http://www.w3.org/1999/xlink|xlink:href'],
    `/api/browser/${S}/${CDN}/i.svg`,
    'xlink:href 也要搬进来',
  );
});

test('rewriteHtml: 有逐属性 accessor 的引擎里，style.backgroundImage 也照样改写（兜底层）', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/'));
  const shim = out.match(/<script>([\s\S]*?)<\/script>/)[1];
  const observed = [];
  const callbacks = [];
  const Ob = function (cb) {
    callbacks.push(cb);
    this.observe = (t, o) => observed.push(o);
  };
  // CSSOM 的 setter 挂在 CSSStyleDeclaration.prototype 上，形状跟真浏览器一致。
  const cssProto = {};
  const stored = {};
  for (const key of ['backgroundImage', 'background', 'listStyleImage', 'maskImage']) {
    Object.defineProperty(cssProto, key, {
      enumerable: true,
      configurable: true,
      get() {
        return stored[key] || '';
      },
      set(v) {
        stored[key] = v;
      },
    });
  }
  cssProto.setProperty = function (n, v) {
    stored[n] = v;
  };
  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    MutationObserver: Ob,
    location: { origin: 'http://127.0.0.1:3003' },
    document: { addEventListener: () => {}, querySelector: () => null, documentElement: { nodeType: 1 } },
    console,
  };
  context.window = {
    parent: null,
    location: context.location,
    MutationObserver: Ob,
    CSSStyleDeclaration: { prototype: cssProto },
  };
  vm.createContext(context);
  vm.runInContext(shim, context);

  const CDN = originToken('https://at.alicdn.com');
  const el = Object.create(cssProto);
  el.style = cssProto;
  cssProto.backgroundImage = 'url(//at.alicdn.com/t/a.png)';
  assert.equal(
    stored.backgroundImage,
    `url(/api/browser/${S}/${CDN}/t/a.png)`,
    '省略协议的背景图要搬进代理',
  );

  // setProperty 这条路径同理（懒加载指令、动画库都走它）。引号被剥掉是安全的：
  // 代理路径里没有空格/括号/引号，CSS 的 url() 三种写法都接受。
  cssProto.setProperty('background-image', 'url("https://img.pconline.com.cn/x.jpg")');
  assert.equal(
    stored['background-image'],
    `url(/api/browser/${S}/${originToken('https://img.pconline.com.cn')}/x.jpg)`,
  );

  // 非 url 的样式值原样不动，别把颜色、尺寸也“改写”了。
  cssProto.backgroundImage = 'none';
  assert.equal(stored.backgroundImage, 'none');
  cssProto.backgroundImage = 'linear-gradient(#fff, #000)';
  assert.equal(stored.backgroundImage, 'linear-gradient(#fff, #000)');

  // 运行时插进来的 <style>：正文里的 url() 也要搬。
  assert.equal(callbacks.length, 1);
  const styleEl = {
    nodeType: 1,
    tagName: 'STYLE',
    textContent: '.bg{background:url(//g.alicdn.com/x/a.webp)}',
    getAttribute: () => null,
    setAttribute: () => {},
    querySelectorAll: () => [],
  };
  callbacks[0]([{ type: 'childList', addedNodes: [styleEl] }]);
  assert.equal(
    styleEl.textContent,
    `.bg{background:url(/api/browser/${S}/${originToken('https://g.alicdn.com')}/x/a.webp)}`,
  );

  // style 属性变更也在监听范围内（`el.setAttribute("style", ...)` 那条路）。
  assert.ok(observed[0].attributeFilter.includes('style'), 'style 要在 attributeFilter 里');
});

test('rewriteHtml: innerHTML 插进来的标记在解析前就被改写（灰图的最后一类）', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/'));
  const shim = out.match(/<script>([\s\S]*?)<\/script>/)[1];

  // 元素桩：innerHTML 的 setter 记录“真正交给解析器的字符串”。
  const assigned = [];
  const iah = [];
  function ElementStub() {}
  Object.defineProperty(ElementStub.prototype, 'innerHTML', {
    configurable: true,
    enumerable: true,
    get() {
      return '';
    },
    set(v) {
      assigned.push(v);
    },
  });
  ElementStub.prototype.insertAdjacentHTML = function (pos, txt) {
    iah.push([pos, txt]);
  };

  // DOMParser 桩：真浏览器里它解析字符串但不加载资源，正是我们想要的性质。
  // 这里用正则把 style/src 抠出来当作元素属性，让 shim 的 fixAttr 去改。
  const dom = { style: null, src: null };
  let parses = 0;
  function DOMParserStub() {
    this.parseFromString = (t) => {
      parses += 1;
      const sm = /style="([^"]*)"/.exec(t);
      dom.style = sm ? sm[1] : null;
      const im = /src="([^"]*)"/.exec(t);
      dom.src = im ? im[1] : null;
      const body = {
        querySelectorAll: () => [
          {
            getAttribute: (k) => (k === 'style' ? dom.style : k === 'src' ? dom.src : null),
            setAttribute: (k, v) => {
              if (k === 'style') dom.style = v;
              else if (k === 'src') dom.src = v;
            },
          },
        ],
        get innerHTML() {
          let s = '';
          if (dom.style !== null) s += ` style="${dom.style}"`;
          if (dom.src !== null) s += ` src="${dom.src}"`;
          return `<i${s}></i>`;
        },
      };
      return { body };
    };
  }

  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    MutationObserver: function () {
      this.observe = () => {};
    },
    location: { origin: 'http://127.0.0.1:3003' },
    document: { addEventListener: () => {}, querySelector: () => null, documentElement: { nodeType: 1 } },
    console,
  };
  context.window = {
    parent: null,
    location: context.location,
    MutationObserver: context.MutationObserver,
    DOMParser: DOMParserStub,
    Element: ElementStub,
  };
  vm.createContext(context);
  vm.runInContext(shim, context);

  const CDN = originToken('https://at.alicdn.com');
  const host = Object.create(context.window.Element.prototype);
  host.innerHTML = '<div style="background:url(//at.alicdn.com/t/a.png)"><img src="//at.alicdn.com/t/b.png"></div>';
  assert.equal(assigned.length, 1, 'innerHTML 没被接住');
  assert.ok(
    assigned[0].includes(`url(/api/browser/${S}/${CDN}/t/a.png)`),
    `背景图没搬进代理: ${assigned[0]}`,
  );
  assert.ok(assigned[0].includes(`/api/browser/${S}/${CDN}/t/b.png`), `img 没搬进代理: ${assigned[0]}`);

  // insertAdjacentHTML 同理。
  host.insertAdjacentHTML('beforeend', '<img src="https://img.example.net/x.jpg">');
  assert.equal(iah.length, 1);
  assert.ok(iah[0][1].includes(`/api/browser/${S}/${originToken('https://img.example.net')}/x.jpg`), iah[0][1]);

  // 只有相对路径的标记不值得再解析一遍（大列表频繁 innerHTML，别把主线程搭进去）。
  const before = parses;
  host.innerHTML = '<ul><li>你好</li><li>世界</li></ul>';
  assert.equal(parses, before, '没有外部地址就不该多跑一遍 DOMParser');
  assert.equal(assigned[assigned.length - 1], '<ul><li>你好</li><li>世界</li></ul>', '原样交回');
});

test('rewriteHtml: el.style 是普通数据属性（Chrome 的真实形状）也照样改写', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/'));
  const shim = out.match(/<script>([\s\S]*?)<\/script>/)[1];
  const CDN = originToken('https://at.alicdn.com');
  const writes = [];

  // 关键：真浏览器里 CSSStyleDeclaration 上没有 backgroundImage 的 accessor，
  // 赋值走 CSSOM 的 named-property。所以桩对象也必须是普通数据属性，否则测的是
  // 一个线上不存在的形状（上一版就是这么“通过”的）。
  const styleObj = {
    setProperty(n, v) {
      this[n] = v;
    },
  };
  function HTMLElementStub() {}
  Object.defineProperty(HTMLElementStub.prototype, 'style', {
    configurable: true,
    enumerable: true,
    get() {
      return styleObj;
    },
    set(v) {
      styleObj.cssText = v;
    },
  });

  const dom = { style: null, src: null };
  function DOMParserStub() {
    this.parseFromString = (t) => {
      const sm = /style="([^"]*)"/.exec(t);
      dom.style = sm ? sm[1] : null;
      const im = /src="([^"]*)"/.exec(t);
      dom.src = im ? im[1] : null;
      const body = {
        querySelectorAll: () => [
          {
            getAttribute: (k) => (k === 'style' ? dom.style : k === 'src' ? dom.src : null),
            setAttribute: (k, v) => {
              if (k === 'style') dom.style = v;
              else if (k === 'src') dom.src = v;
            },
          },
        ],
        get innerHTML() {
          let s = '';
          if (dom.style !== null) s += ` style="${dom.style}"`;
          if (dom.src !== null) s += ` src="${dom.src}"`;
          return `<i${s}></i>`;
        },
      };
      return { body };
    };
  }

  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    WeakMap,
    Proxy,
    MutationObserver: function () {
      this.observe = () => {};
    },
    location: { origin: 'http://127.0.0.1:3003' },
    document: {
      addEventListener: () => {},
      querySelector: () => null,
      documentElement: { nodeType: 1 },
      write(t) {
        writes.push(t);
      },
      writeln(t) {
        writes.push(t);
      },
    },
    console,
  };
  context.window = {
    parent: null,
    location: context.location,
    MutationObserver: context.MutationObserver,
    DOMParser: DOMParserStub,
    HTMLElement: HTMLElementStub,
  };
  vm.createContext(context);
  vm.runInContext(shim, context);

  const el = Object.create(HTMLElementStub.prototype);
  el.style.backgroundImage = 'url(//at.alicdn.com/t/a.png)';
  assert.equal(styleObj.backgroundImage, `url(/api/browser/${S}/${CDN}/t/a.png)`, '懒加载背景图要搬进代理');

  // cssText 整串赋值（style-loader、动画库常用）。
  el.style.cssText = 'background:url(https://cdn-static.sspai.com/ui/badge/x.png) no-repeat';
  assert.equal(
    styleObj.cssText,
    `background:url(/api/browser/${S}/${originToken('https://cdn-static.sspai.com')}/ui/badge/x.png) no-repeat`,
  );

  // setProperty 那条路同理。
  el.style.setProperty('background-image', 'url(//at.alicdn.com/t/b.png)');
  assert.equal(styleObj['background-image'], `url(/api/browser/${S}/${CDN}/t/b.png)`);

  // 非 url 的值、身份、以及重复取用都不能被搞坏。
  el.style.color = 'red';
  assert.equal(styleObj.color, 'red');
  assert.equal(el.style, el.style, '同一个元素两次 .style 应是同一个对象');

  // document.write("<script src=//hm.baidu.com/hm.js>") 这类统计脚本：字符串在交给
  // HTML 解析器之前先改写，否则它是文档里唯一还漏着外部地址的入口。
  context.document.write('<script src="//hm.baidu.com/hm.js?abc"><\/script>');
  assert.ok(
    writes[0].includes(`/api/browser/${S}/${originToken('https://hm.baidu.com')}/hm.js?wd=abc`),
    `document.write 没改写: ${writes[0]}`,
  );
});

test('rewriteHtml: shim 里没有反斜杠转义被字符串吃掉留下的非法正则', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/'));
  // `/^/+/` 这种残骸正是 `replace(/^\/+/,'')` 写在单引号字符串里的结果。
  assert.ok(!out.includes('/^/+/'), out.slice(out.indexOf('function j'), out.indexOf('function j') + 120));
});

test('rewriteHtml: shim 的 submit 改 action，并把新窗口目标留在本帧', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/docs/a.html'));
  const handlers = {};
  const posted = [];
  const context = {
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    URL,
    location: { origin: 'http://127.0.0.1:3003' },
    document: { addEventListener: (type, fn) => { handlers[type] = fn; }, querySelector: () => null },
    console,
  };
  context.window = { parent: { postMessage: (m) => posted.push(m) }, frames: {}, location: context.location, open: () => null };
  vm.createContext(context);
  vm.runInContext(out.match(/<script>([\s\S]*?)<\/script>/)[1], context);

  // action 为空（提交到当前页）时不能误改，但 target="_blank" 必须收回到本帧：
  // 否则表单带着数据弹出到真浏览器里。
  const form = {
    attrs: { action: 'https://example.com/search', target: '_blank' },
    getAttribute(name) { return this.attrs[name] ?? null; },
    setAttribute(name, value) { this.attrs[name] = value; },
  };
  handlers.submit({ target: form });
  assert.equal(form.attrs.action, `/api/browser/${S}/${T}/search`);
  assert.equal(form.attrs.target, '_self');

  const sameOriginForm = { attrs: { action: '/local' }, getAttribute(n) { return this.attrs[n] ?? null; }, setAttribute(n, v) { this.attrs[n] = v; } };
  handlers.submit({ target: sameOriginForm });
  assert.equal(sameOriginForm.attrs.action, `/api/browser/${S}/${T}/local`);
});

test('rewriteCssUrls: 绝对 url() 进代理，相对值不动（已按样式表代理路径解析）', () => {
  const css =
    '.a{background:url(https://example.com/img/a.png)} .b{background:url("../i.png")} .c{background:url("/i.png")} .d{background:url("data:image/gif,x")}';
  const out = rewriteCssUrls(S, css, 'https://example.com/css/site.css');
  assert.ok(out.includes(`url("${ROOT}/img/a.png")`), out);
  assert.ok(out.includes(`url("${ROOT}/i.png")`), out);
  assert.ok(out.includes('url("../i.png")'), out);
  assert.ok(out.includes('data:image/gif,x'), out);
});

test('rewriteHtml: 内容空白的文档会向工具栏报 blank（含沙箱隔离模式）', () => {
  const out = rewriteHtml('<html><head></head><body></body></html>', ctx('https://example.com/blank'));
  const shim = out.match(/<script>([\s\S]*?)<\/script>/)[1];

  function run(text) {
    const posted = [];
    const context = {
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      URL,
      // The blank check is a timer, so run it deterministically.
      setTimeout: (fn) => {
        fn();
        return 1;
      },
      console,
      location: { origin: SELF, pathname: '/api/browser/s1/x', search: '' },
      document: {
        addEventListener() {},
        querySelector: () => null,
        readyState: 'complete',
        body: { innerText: text, textContent: text },
        documentElement: {},
      },
    };
    context.window = {
      parent: { postMessage: (m) => posted.push(m) },
      addEventListener() {},
      frames: {},
      location: context.location,
      open: () => null,
    };
    vm.createContext(context);
    vm.runInContext(shim, context);
    return posted;
  }

  const blank = run('');
  assert.ok(
    blank.some((m) => m.type === 'workdash.browser.blank'),
    '空白文档没有上报：工具栏无法解释白屏',
  );
  // The parent needs the address of the document that went blank so it can
  // offer "open in a new tab" for the right page.
  assert.equal(blank.find((m) => m.type === 'workdash.browser.blank').href, '/api/browser/s1/x');

  const content = run('这里有一段真实内容，不是白屏。');
  assert.ok(!content.some((m) => m.type === 'workdash.browser.blank'), '正常页面被误报成白屏');
});
