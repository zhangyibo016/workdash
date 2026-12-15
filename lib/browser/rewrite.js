/**
 * lib/browser/rewrite.js — HTML rewriting for proxied documents.
 *
 * A proxy that only strips `X-Frame-Options` gives you a page that renders once
 * and then escapes the moment you click anything: the document is served from
 * `/api/browser/<session>/<token>/…`, but its links, images and forms still point at
 * `https://example.com/…`, and those go back to a host that refuses to be framed.
 *
 * So a proxied document gets three things:
 *   1. a `<base>` inside the proxy namespace, which resolves *relative* URLs
 *      through us without any script,
 *   2. attribute rewriting for what `<base>` cannot reach — root-relative
 *      (`/docs/x` resolves against OUR origin, not the upstream one) and
 *      absolute URLs, including `srcset`, which is a list and not a single URL,
 *   3. a runtime shim for what markup cannot reach: `fetch`, `XMLHttpRequest`,
 *      form actions.
 *
 * `integrity` and `crossorigin` are dropped: we transform the bytes, so the
 * publisher's SRI hash can never match and the browser would refuse the
 * subresource outright.
 *
 * Rewriting never touches `<script>`/`<style>` bodies or comments — a JS string
 * containing `src="http://x"` must stay that string. The patterns are regex
 * rather than a parser on purpose: the document is untrusted input, a real parser
 * would add a dependency and a second serialisation step that can itself change
 * behaviour, and what a regex misses degrades to "that one widget is broken",
 * which the toolbar's open-in-a-real-tab escape hatch covers.
 */

import { joinProxy, normalizeSession, originToken, sessionRoot, toProxyBase } from './proxyPath.js';

/** URL-bearing attributes worth rewriting. `srcset` variants are handled as lists. */
const URL_ATTRIBUTES = [
  'href',
  'src',
  'srcset',
  'action',
  'formaction',
  'poster',
  'data-src',
  'data-srcset',
  'data-href',
  'background',
  'cite',
  'longdesc',
  // 内联 style 里的 url() 也是图片的主战场：SSR 出来的 `<div style="background-image:
  // url(https://cdn/x.png)">` 在解析时就发请求，运行时的 MutationObserver 追不上它。
  'style',
];

const LIST_ATTRIBUTES = new Set(['srcset', 'data-srcset']);

// Built by concatenation, not a template literal: an unquoted attribute value
// ends at whitespace, a quote, `=`, `<`, `>` or a backtick, and that backtick
// inside a template literal would end the literal instead of the character class.
// Three capturing groups in a fixed order — double-quoted, single-quoted, bare —
// which is what `rewriteAttributes` destructures.
const UNQUOTED_VALUE = '[^\\s"\'`=<>]+';
const ATTRIBUTE_PATTERN = new RegExp(
  '\\b(' + URL_ATTRIBUTES.join('|') + ')\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|(' + UNQUOTED_VALUE + '))',
  'giu',
);

/** Regions whose text must survive untouched: script/style bodies, comments. */
const RAW_REGION_PATTERN =
  /(<script\b[^>]*>)([\s\S]*?)(<\/script>)|(<style\b[^>]*>)([\s\S]*?)(<\/style>)|(<!--[\s\S]*?-->)/giu;

const META_HTTP_EQUIV_PATTERN = /<meta\b[^>]*http-equiv\s*=\s*("([^"]*)"|'([^']*)')[^>]*>/giu;
const INTEGRITY_PATTERN = /\s+integrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`=<>]+)/giu;
const CROSSORIGIN_PATTERN = /\s+crossorigin\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`=<>]+)/giu;

/**
 * @param {string} session browsing session id (cookie jar key), from the client
 * @param {string} documentUrl the upstream URL actually fetched (after redirects)
 * @param {string} selfOrigin our own origin, e.g. `http://127.0.0.1:3003`
 */
export function buildRewriteContext(session, documentUrl, selfOrigin) {
  const url = new URL(documentUrl);
  return {
    session: normalizeSession(session),
    origin: url.origin,
    documentUrl: url.toString(),
    token: originToken(url.origin),
    // `toProxyBase` puts the `/` between token and path; concatenating here is
    // what produced `/api/browser/p/<token>docs/a.html` before that was fixed.
    base: toProxyBase(session, url),
    selfOrigin,
  };
}

/** Proxy path for a parsed absolute URL, inside the same session's namespace. */
function proxyPathFor(url, context) {
  return joinProxy(context.session, originToken(url.origin), url.pathname, url.search);
}

/**
 * Absolute, root-relative and protocol-relative URLs become proxy paths.
 * Plain-relative values return null: `<base>` resolves those, and resolving them
 * here too would need the document's directory and risk double-rewriting.
 * Non-fetchable schemes return null as well.
 */
export function toProxied(rawUrl, context) {
  const value = String(rawUrl ?? '').trim();
  if (!value || value.startsWith('#')) return null;
  if (/^(mailto:|tel:|sms:|geo:|javascript:|data:|blob:|about:|file:|chrome:|intent:|ws:|wss:)/i.test(value)) {
    return null;
  }

  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(value);
  const rootRelative = value.startsWith('/');
  // `x.png`, `../x.png`, `?q=1` — `<base>`'s job.
  if (!hasScheme && !rootRelative) return null;

  let absolute;
  try {
    // Root-relative values resolve against the UPSTREAM origin. That is the
    // entire point: against our own origin they would leave the proxy and start
    // talking to the dashboard's own API.
    absolute = new URL(value, rootRelative ? context.origin : context.documentUrl);
  } catch {
    return null;
  }
  if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') return null;
  // Never route our own origin back through the proxy: a link that returns to
  // the dashboard would carry the dashboard's own session into the frame.
  if (absolute.origin === context.selfOrigin) return null;

  const path = proxyPathFor(absolute, context);
  return path === value ? null : path;
}

/** `srcset="a.png 1x, https://cdn/b.png 2x"` — rewrite each candidate's URL only. */
function rewriteCandidateList(value, context) {
  const out = [];
  let changed = false;
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue; // a trailing comma must not invent a candidate
    const tokens = trimmed.split(/\s+/);
    const rewritten = toProxied(tokens[0], context);
    if (rewritten) {
      changed = true;
      out.push([rewritten, ...tokens.slice(1)].join(' '));
    } else {
      out.push(trimmed);
    }
  }
  return changed ? out.join(', ') : null;
}

/** `<meta http-equiv>` twins of the headers we strip: CSP/XFO go, refresh is re-pointed. */
function rewriteMeta(match, context) {
  const equivalent = (/http-equiv\s*=\s*["']([^"']+)["']/i.exec(match) || [])[1] || '';
  const name = equivalent.trim().toLowerCase();
  if (name === 'content-security-policy' || name === 'x-frame-options') return '';
  if (name === 'refresh') {
    const url = /url\s*=\s*(["']?)([^"'>]+)\1/i.exec(match);
    if (!url) return match;
    const proxied = toProxied(url[2].trim(), context);
    if (!proxied) return match;
    return match.replace(url[2], proxied);
  }
  return match;
}

/**
 * One markup pass: meta neutralisation, URL attributes, then the SRI/crossorigin
 * hints our transformed bytes can never satisfy.
 */
function rewriteAttributes(markup, context) {
  return markup
    .replace(META_HTTP_EQUIV_PATTERN, (match) => rewriteMeta(match, context))
    .replace(ATTRIBUTE_PATTERN, (match, name, double, single, bare) => {
      const value = double ?? single ?? bare ?? '';
      if (!value) return match;
      const lower = String(name).toLowerCase();
      if (lower === 'style') {
        // 内联样式是一段 CSS，不是单个 URL：只搬 url()，其余声明一个字都不动。
        const css = rewriteCssInContext(context, value, true);
        if (css === value) return match;
        const sQuote = single !== undefined ? "'" : '"';
        // 用双引号包属性时不能把裸双引号留在里面（那会提前结束属性值）。
        const safe = sQuote === '"' ? css.replace(/"/g, "'") : css;
        return `${lower}=${sQuote}${safe}${sQuote}`;
      }
      const rewritten = LIST_ATTRIBUTES.has(lower)
        ? rewriteCandidateList(value, context)
        : toProxied(value, context);
      if (!rewritten) return match;
      const quote = single !== undefined ? "'" : '"';
      return `${lower}=${quote}${rewritten}${quote}`;
    })
    .replace(INTEGRITY_PATTERN, '')
    .replace(CROSSORIGIN_PATTERN, '');
}

/**
 * The runtime shim, as string concatenation with no template literals and no
 * `</script>` sequence inside any string: it is spliced into an untrusted
 * document and must not be able to terminate its own tag.
 */
function shimScript(context) {
  const parts = [
    // `(function(){…})();` — not `((){…})()`, which is `()` followed by a block
    // and a SyntaxError. An unparsable shim is worse than none: every proxied page
    // throws in the console and no fetch/XHR/form mapping ever registers.
    '<script>(function(){"use strict";',
    // P is session-scoped, so a proxied page cannot address another tab's
    // cookie jar by guessing a path.
    'var P=',
    JSON.stringify(sessionRoot(context.session)),
    ',T=',
    JSON.stringify(context.token),
    ',U=',
    JSON.stringify(context.origin),
    ',D=',
    JSON.stringify(context.documentUrl),
    ',S=',
    JSON.stringify(context.selfOrigin),
    ';',
    'function b64(s){try{return btoa(s).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");}catch(e){return T;}}',
    // `<token>/<path>` — the slash is load-bearing. A base64url token has no
    // fixed length, so `…Q` + `docs/a.html` would decode as one long token and
    // route the request to the wrong host.
    // No backslashes in here on purpose: this line lives inside a single-quoted
    // JS string, where `\/` silently collapses to `/` and would emit the invalid
    // regex `/^/+/` — a syntax error that kills the whole shim.
    'function j(t,r,q){var p=String(r);while(p.charAt(0)==="/")p=p.slice(1);',
    // 尾斜杠要转义带走（Next 的 308 会吃掉字面尾斜杠，上游那条目录地址就 404 了）；
    // 站点根目录反过来：干脆不留斜杠，省掉一次 308 往返。
    'if(p.slice(-1)==="/")p=p.slice(0,-1)+"%2F";else if(/%2F$/i.test(p))p=p.slice(0,-3)+"%252F";',
    'var s=q?String(q):"";if(s.charAt(0)==="?")s=s.slice(1);',
    'return P+t+(p?"/"+p:"")+(s?"?wd="+encodeURIComponent(s):"");}',
    // Map one JS-supplied URL into the proxy namespace. Relative values are left
    // alone: they already resolve against the injected <base>.
    'function m(u){try{u=String(u);',
    'if(u.length>=P.length&&u.indexOf(P)===0)return u;',
    'if(S&&u.indexOf(S)===0)return u;',
    'if(u.charAt(0)==="/"&&u.charAt(1)!=="/"){var r=new URL(U+u);return j(T,r.pathname,r.search);}',
    // `//cdn.site/x.js` 这种省略协议的写法：浏览器会拿*当前文档*的方案去补，而当前
    // 文档是我们的 http 面板 —— 于是它既逃出代理，又猜错方案，只剩一串 301。协议要按
    // 上游那页算（U 的前缀就是上游方案），host/path 才取自这个值本身。
    'if(u.charAt(0)==="/"&&u.charAt(1)==="/"){var pr=U.slice(0,U.indexOf(":")+1);',
    'var g=new URL(pr+u);return j(b64(g.origin),g.pathname,g.search);}',
    'if(/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u)){var a=new URL(u);',
    'if(a.protocol!=="http:"&&a.protocol!=="https:")return u;',
    'if(a.origin===location.origin)return u;',
    'return j(b64(a.origin),a.pathname,a.search);}',
    'return u;}catch(e){return u;}}',
    'var f=window.fetch;if(f){window.fetch=function(i,o){',
    'if(typeof i==="string"){var p=m(i);if(p!==i)i=p;}',
    'else if(i&&typeof i==="object"&&typeof i.url==="string"){try{i=new Request(m(i.url),i);}catch(e){}}',
    'return f.call(this,i,o);};}',
    'var X=window.XMLHttpRequest;if(X&&X.prototype&&X.prototype.open){var op=X.prototype.open;',
    'X.prototype.open=function(tu,u){var a=[].slice.call(arguments);if(typeof u==="string")a[1]=m(u);return op.apply(this,a);};}',
    // sendBeacon 是第三条出站的腿（B 站的埋点与播放心跳走它，表单和 XHR 都包住了、
    // 它漏在外面就直接把「这位访客正看着哪一页」连着我们工作台的地址发给第三方）。
    // 包上之后它和其它请求一样进代理命名空间，Cookie 与 Referer 都按本站规矩带。
    'try{var nv=window.navigator;if(nv&&nv.sendBeacon){var sb=nv.sendBeacon;',
    'nv.sendBeacon=function(u,d){try{return sb.call(nv,typeof u==="string"?m(u):u,d);}catch(e){return false;}};}}catch(e){}',
    // Form actions set from JS bypass the markup pass.
    'document.addEventListener("submit",function(e){var t=e.target;',
    'if(!t||!t.getAttribute)return;',
    'var a=t.getAttribute("action");if(a){var p=m(a);if(p&&p!==a)t.setAttribute("action",p);}',
    // A form whose target is a new window would open the real browser with the
    // body in it. Keep it in this frame: the data still goes, nothing escapes.
    'var tg=t.getAttribute("target");',
    'if(tg&&tg!=="_self"&&(!window.frames||!window.frames[tg]))t.setAttribute("target","_self");});',
    // Same story for links that a page builds at runtime: the markup pass already
    // ran, so an `<a href="https://other-host/x">` created by script would take the
    // frame straight out of the proxy namespace and onto the open internet — which
    // is what this feature exists to avoid (and, on a network that cannot reach the
    // site directly, a "refused to connect" page). Capture phase, so it happens
    // before the browser starts the navigation.
    //
    // A link that asks for a *new* window is the other half of the problem: search
    // engines and most Chinese portals put target="_blank" on nearly every result,
    // and a sandboxed popup lands in the user's real browser, outside this app. So
    // anything that would leave the frame is turned into an in-app tab instead, via
    // a message the toolbar listens for; only a frame with no toolbar (opened
    // directly) still falls back to the browser's own behaviour.
    'function ask(h){try{if(window.parent!==window&&h){',
    'window.parent.postMessage({type:"workdash.browser.openTab",href:h},"*");return true;}}catch(e){}',
    'return false;}',
    'function baseTarget(){try{var b=document.querySelector("base[target]");',
    'return b?b.getAttribute("target")||"":"";}catch(e){return""}}',
    'document.addEventListener("click",function(e){try{var el=e.target;',
    'if(!el||!el.closest)return;var a=el.closest("a,area");if(!a)return;',
    'var raw=a.getAttribute("href");if(!raw)return;var p=m(raw);',
    'if(p&&p!==raw)a.setAttribute("href",p);',
    // 只有落在我们命名空间里的地址才归这个 handler 管。`mailto:`、`tel:`、
    // `javascript:` 这些原样返回的，交回浏览器按它自己的能力处理（那是用户要的：
    // 点邮件地址就该开邮件客户端，不该在面板里“打开”出一个错误页）。
    'if(!(p&&p.length>=P.length&&p.indexOf(P)===0))return;',
    'var t=a.getAttribute("target")||baseTarget();',
    // 按住 Ctrl/Cmd/Shift 点就是“新开一个”的意思，跟 target 写没写无关。
    'var mod=!!(e.ctrlKey||e.metaKey||e.shiftKey||e.altKey);',
    // 普通左键、没写 target：就在这一页里跳，交给浏览器原生行为（地址栏本来就是
    // 我们的代理路径，跳完自然跟着更新）。
    'if(!mod&&!t)return;',
    'if(!mod&&(t==="_self"||window.frames[t]))return;',
    'e.preventDefault();',
    'if(!mod&&(t==="_top"||t==="_parent")){location.href=p;return;}',
    'if(!ask(p)){window.open(p);}',
    '}catch(err){}},true);',
    // `window.open` is the other way a page leaves the namespace.
    // 不能返回 null：页面拿到 null 就以为弹窗被拦截，常见写法是「重试 / 换个方式再开 /
    // 定时器轮询 w.closed」，在本应用里就变成每隔几百毫秒投一条 openTab —— 用户看到的
    // 「自动跳无数个标签页」是这个循环，不是站点真的想开那么多页。给一个可轮询的替身，
    // 循环自然断掉；真正的标签页由工具栏那边统一开。
    'function fakeWin(u){var w={closed:false,opener:null,name:"",',
    'location:{href:String(u||""),replace:function(x){try{location.href=x;}catch(e){}},',
    'assign:function(x){try{location.href=x;}catch(e){}},reload:function(){},',
    'toString:function(){return String(u||"");}},',
    'focus:function(){},blur:function(){},postMessage:function(){},print:function(){},stop:function(){},',
    'alert:function(){},confirm:function(){return false;},prompt:function(){return null;},',
    'close:function(){w.closed=true;},moveTo:function(){},moveBy:function(){},resizeTo:function(){},',
    'document:{write:function(){},writeln:function(){},open:function(){return this;},close:function(){},',
    'querySelector:function(){return null;},querySelectorAll:function(){return [];}}};',
    'w.self=w;w.window=w;w.top=w;w.parent=w;return w;}',
    'var wo=window.open;if(wo){window.open=function(u,n,f){var p=u;',
    'if(typeof u==="string")p=m(u);',
    'if(typeof p==="string"){if(n==="_self"){location.href=p;return fakeWin(p);}if(ask(p))return fakeWin(p);}',
    'return wo.call(this,p,n,f);};}',
    // 图片、视频、按需加载的脚本和样式才是“站点打开了但什么都没有”的主因：webpack
    // 的分块加载器和懒加载代码是直接用 JS 给 .src/.href 赋值的，既不经过 markup 那一
    // 遍，也不经过 setAttribute，`<base>` 更管不了属性赋值 —— 于是请求从浏览器直连
    // CDN（协议还被猜成 http），站点拿到的是一串 301。这里包一层原型上的属性 setter，
    // 再用 MutationObserver 兜住走 setAttribute 的那部分。
    'var AKEY=["href","src","srcset","poster","data-src","data-srcset","background","cite","action","formaction","style"];',
    'var SEL="["+AKEY.join("],[")+"]";',
    'function q(s){s=s.trim();var a=s.charAt(0);',
    'if(a===String.fromCharCode(34)||a===String.fromCharCode(39))s=s.slice(1,-1).trim();return s;}',
    // style="background:url(//cdn/x.png)"：属性赋值同样绕过 markup 那一遍。
    'function cf(t){try{return t.replace(/url[(]([^)]*)[)]/gi,function(mt,u){',
    'var s=q(u);if(!s||s.indexOf("data:")===0)return mt;var p=m(s);',
    'return p&&p!==s?"url("+p+")":mt;});}catch(e){return t}}',
    // srcset 是「候选列表」，整串不是 URL：逐个地址映射，宽度描述符留着。
    'function rl(v){try{var o=[];var ps=String(v).split(",");',
    'for(var i=0;i<ps.length;i++){var tk=ps[i].trim();if(!tk)continue;var sp=tk.split(" ");',
    'var p=m(sp[0]);if(p&&p!==sp[0])sp[0]=p;tk=sp.join(" ");o.push(tk);}',
    // 逗号后必须跟空格：按规范解析 srcset 时，逗号只有在“后面是空白或到此为止”
    // 才算候选分隔符，否则它是 URL 的一部分。拼成 `a.jpg,b.jpg 2x` 的话，
    // Chrome 会把 `a.jpg,b.jpg` 当成一条地址去请求（apple.com 首页整版图片 404）。
    'return o.length?o.join(", "):v;}catch(e){return v}}',
    'function fixAttr(el){try{if(!el||!el.getAttribute)return;',
    'for(var i=0;i<AKEY.length;i++){var k=AKEY[i];var v=el.getAttribute(k);',
    'if(typeof v!=="string"||!v)continue;',
    'if(k==="srcset"||k==="data-srcset"){var r=rl(v);if(r!==v)el.setAttribute(k,r);continue;}',
    // 只处理会逃逸的写法：`//host/`、根相对 `/x`（`<base>` 不管绝对路径）和显式 http(s)。
    'if(v.charAt(0)!=="/"&&v.indexOf("http")!==0)continue;',
    'var p=m(v);if(p&&p!==v)el.setAttribute(k,p);}',
    'var s=el.getAttribute("style");',
    'if(s&&s.indexOf("url(")>=0){var c=cf(s);if(c!==s)el.setAttribute("style",c);}}catch(e){}}',
    'function wrapProto(name){try{var pr=window[name]?window[name].prototype:null;if(!pr)return;',
    '["src","href","srcset","poster"].forEach(function(key){try{',
    'var d=Object.getOwnPropertyDescriptor(pr,key);',
    'if(!d||typeof d.set!=="function"||typeof d.get!=="function")return;',
    'Object.defineProperty(pr,key,{configurable:true,enumerable:d.enumerable,get:d.get,',
    // srcset 是「候选列表」，整串不是一个 URL：必须交给 rl() 逐个映射。走 m() 的话
    // 根相对的多候选值（`/v/a.jpg,/v/a_2x.jpg 2x`，逗号后没有空格）会被 new URL 当成
    // 一条路径吞掉，两个地址被粘成一条 404 —— apple.com 首页整版图片就是这么没的。
    'set:function(v){if(typeof v==="string"){var p=key==="srcset"?rl(v):m(v);if(p&&p!==v)v=p;}',
    'return d.set.call(this,v);}});',
    '}catch(e){}});}catch(e){}}',
    '["HTMLScriptElement","HTMLLinkElement","HTMLImageElement","HTMLMediaElement","HTMLSourceElement",'
    + '"HTMLIFrameElement","HTMLInputElement","HTMLTrackElement"].forEach(wrapProto);',
    // 懒加载指令通常是 `el.style.backgroundImage = "url(//cdn/x.png)"`：那是 CSSOM
    // 属性赋值，不经过 setAttribute，也不经过 markup 那一遍 —— 图片直接打到 CDN，
    // 没有 Referer 就 403，浏览器再把这段 HTML 当图片嗅探（ORB），于是整页图位空白。
    'function wrapCss(key){try{var pr=window.CSSStyleDeclaration?window.CSSStyleDeclaration.prototype:null;',
    'if(!pr)return;var d=Object.getOwnPropertyDescriptor(pr,key);',
    'if(!d||typeof d.set!=="function"||typeof d.get!=="function")return;',
    'Object.defineProperty(pr,key,{configurable:true,enumerable:d.enumerable,get:d.get,',
    'set:function(v){if(typeof v==="string"){var p=cf(v);if(p!==v)v=p;}return d.set.call(this,v);}});',
    '}catch(e){}}',
    '["backgroundImage","background","listStyleImage","borderImage","borderImageSource","maskImage","cursor"].forEach(wrapCss);',
    // 上面那层包住每个 CSS 属性 setter 的写法在 Chrome 里其实是空转：
    // CSSStyleDeclaration 上并没有逐属性的 accessor，`style.backgroundImage = x`
    // 走的是 CSSOM 的 named-property 机制。所以改成包住 `el.style` 本身 —— 一层
    // Proxy，赋值时改写字符串。这同时接住了 cssText 和 setProperty 两条路。
    'var SM=new WeakMap();',
    'function pw(st){try{return new Proxy(st,{set:function(t,k,v){',
    'if(typeof v==="string"){var p=cf(v);if(p!==v)v=p;}t[k]=v;return true;},',
    'get:function(t,k){if(k==="setProperty"){var f=t.setProperty;',
    'if(typeof f!=="function")return f;',
    'return function(n,v,pri){if(typeof v==="string"){var p=cf(v);if(p!==v)v=p;}',
    'return f.call(t,n,v,pri);};}return t[k];}});}catch(e){return st}}',
    'function wrapStyle(ctor){try{if(!ctor)return;',
    'var d=Object.getOwnPropertyDescriptor(ctor.prototype,"style");',
    'if(!d||typeof d.get!=="function")return;',
    'var nd={configurable:true,enumerable:d.enumerable,get:function(){',
    'var s=d.get.call(this);if(!s||typeof s!=="object")return s;',
    'var c=SM.get(this);if(c&&c.t===s)return c.p;',
    'var p=pw(s);SM.set(this,{t:s,p:p});return p;}};',
    'if(typeof d.set==="function")nd.set=d.set;',
    'Object.defineProperty(ctor.prototype,"style",nd);}catch(e){}}',
    'wrapStyle(window.HTMLElement);wrapStyle(window.SVGElement);',
    // `setAttribute("src", "https://cdn/x.png")` 是同步发起请求的：MutationObserver 再快
    // 也要等一个微任务，那时请求已经打到 CDN、没有 Referer、被防盗链挡掉（线上表现就是
    // 「图先裂一下再出来」）。所以要在属性 setter 这一层改写，观察器只当兜底。
    'function wrapSetAttr(ctor){try{if(!ctor||!ctor.prototype)return;',
    'var f=ctor.prototype.setAttribute;if(typeof f!=="function")return;',
    'ctor.prototype.setAttribute=function(n,v){try{var k=String(n).toLowerCase();',
    'if(typeof v==="string"&&v){',
    'if(k==="style"){var c=cf(v);if(c!==v)v=c;}',
    'else if(k==="srcset"||k==="data-srcset"){var r=rl(v);if(r!==v)v=r;}',
    'else if(AKEY.indexOf(k)>=0||k==="xlink:href"){',
    'if(v.charAt(0)==="/"||v.indexOf("http")===0){var p=m(v);if(p&&p!==v)v=p;}}}',
    '}catch(e){}return f.call(this,String(n),v);};}catch(e){}}',
    'wrapSetAttr(window.Element);',
    // SVG 走命名空间版 setter（xlink:href 那一套）。
    'try{var E2=window.Element;var fns=E2&&E2.prototype&&E2.prototype.setAttributeNS;',
    'if(typeof fns==="function")E2.prototype.setAttributeNS=function(ns,n,v){try{',
    'var k=String(n).toLowerCase();',
    'if(typeof v==="string"&&v&&(k==="href"||k==="src"||k==="style"||k==="xlink:href")){',
    'var p=k==="style"?cf(v):m(v);if(p&&p!==v)v=p;}}catch(e){}',
    'return fns.call(this,ns,n,v);};}catch(e){}',
    'try{var CSD=window.CSSStyleDeclaration;',
    'var sp=CSD&&CSD.prototype&&CSD.prototype.setProperty;',
    'if(sp){CSD.prototype.setProperty=function(n,v,pri){var w=v;',
    'if(typeof w==="string"){var p=cf(w);if(p!==w)w=p;}',
    'try{return sp.call(this,n,w,pri);}catch(e2){return;}};}}catch(e){}',
    'if(window.MutationObserver&&document.documentElement){try{',
    'var MO=window.MutationObserver;',
    // 用 innerHTML / v-html 插进来的标记：浏览器在插入那一刻就照着里面的地址发请求，
    // MutationObserver 是微任务里才跑，改得再对也追不上 —— 图已经直连 CDN、没有
    // Referer、被防盗链 403，页面里就是一片灰。所以先把字符串解析一遍再交回去：
    // DOMParser 造出来的文档不加载资源 ✓，改完属性再序列化，解析时看到的已是代理地址。
    'var DP=window.DOMParser?new window.DOMParser():null;',
    'function rh(t){try{if(!DP||t.indexOf("<")===-1)return t;',
    'if(t.indexOf("http")===-1&&t.indexOf("//")===-1&&t.indexOf("url(")===-1)return t;',
    'var d=DP.parseFromString(t,"text/html");var g=d.body.querySelectorAll(SEL);',
    'for(var i=0;i<g.length;i++)fixAttr(g[i]);var h=d.body.innerHTML;return h||t;}catch(e){return t}}',
    'function wrapHtml(ctor,key){try{if(!ctor)return;',
    'var d=Object.getOwnPropertyDescriptor(ctor.prototype,key);',
    'if(!d||typeof d.set!=="function"||typeof d.get!=="function")return;',
    'Object.defineProperty(ctor.prototype,key,{configurable:true,enumerable:d.enumerable,get:d.get,',
    'set:function(v){return d.set.call(this,typeof v==="string"?rh(v):v);}});}catch(e){}}',
    'wrapHtml(window.Element,"innerHTML");wrapHtml(window.Element,"outerHTML");',
    'try{var E=window.Element;var iah=E&&E.prototype&&E.prototype.insertAdjacentHTML;',
    'if(iah)E.prototype.insertAdjacentHTML=function(pos,txt){',
    'return iah.call(this,pos,rh(String(txt)));};}catch(e){}',
    // 统计脚本爱用的 document.write("<script src=//hm.baidu.com/hm.js>")：字符串直接
    // 交给 HTML 解析器，同样在 MutationObserver 之前。这是文档里唯一还漏着外部地址的入口。
    'function wrapWrite(name){try{var f=document[name];if(typeof f!=="function")return;',
    'document[name]=function(){var a=[];',
    'try{for(var i=0;i<arguments.length;i++){var v=arguments[i];',
    'a.push(typeof v==="string"?rh(v):v);}}catch(e){return Function.prototype.apply.call(f,this,arguments);}',
    'return Function.prototype.apply.call(f,this,a);};}catch(e){}}',
    'wrapWrite("write");wrapWrite("writeln");',
    'new MutationObserver(function(list){try{for(var i=0;i<list.length;i++){var it=list[i];',
    'if(it.type==="attributes"){fixAttr(it.target);continue;}',
    'var nd=it.addedNodes;',
    'for(var b=0;b<nd.length;b++){var el=nd[b];if(!el||el.nodeType!==1)continue;',
    'fixAttr(el);',
    // 运行时注入的 <style>（webpack 的 style-loader 就是这么干的）：正文里的 url()
    // 同样要搬进来，否则样式表本身能加载，图还是直连 CDN。
    'if(el.tagName==="STYLE"&&el.textContent){var cs=cf(el.textContent);if(cs!==el.textContent)el.textContent=cs;}',
    'if(el.querySelectorAll){var g=el.querySelectorAll(SEL);for(var c2=0;c2<g.length;c2++)fixAttr(g[c2]);}',
    // 组件把资源挂在 shadow root 里，主树的 querySelector 看不见。
    'if(el.shadowRoot&&el.shadowRoot.querySelectorAll){var h=el.shadowRoot.querySelectorAll(SEL);',
    'for(var d2=0;d2<h.length;d2++)fixAttr(h[d2]);}',
    '}}}catch(e){}}).observe(document.documentElement,',
    '{childList:true,subtree:true,attributes:true,attributeFilter:AKEY});',
    '}catch(e){}}',
    // Tell the toolbar where we ended up. Link clicks inside the frame never go
    // through the component's `navigate`, so without this the address bar keeps
    // showing the URL that was typed, and Back/reload act on the wrong page.
    'try{if(window.parent!==window){window.parent.postMessage({type:"workdash.browser.navigate",href:location.pathname+location.search},"*");}}catch(e){}',
    // A link click navigates the frame directly, so the toolbar never learns that
    // a new document is coming. Report the unload: the parent can show progress
    // instead of leaving the old frame's white gap unexplained.
    'try{window.addEventListener("beforeunload",function(){try{window.parent.postMessage({type:"workdash.browser.loading"},"*");}catch(e){}});}catch(e){}',
    // Finished-but-empty detection. This has to run inside the document: when
    // the frame is sandboxed without allow-same-origin the parent's
    // `contentDocument` is null, which is exactly the mode where sites that touch
    // storage render blank. Report only; the toolbar offers the remedies.
    'try{setTimeout(function(){try{',
    'if(document.readyState==="loading")return;',
    'var b=document.body;if(!b)return;',
    'var tx=(b.innerText||b.textContent||"").replace(/\\s+/g," ").trim();',
    'if(tx.length>=8)return;',
    'if(document.querySelector("img,svg,canvas,video,iframe,object,embed,table,form,input,button,textarea,select"))return;',
    'if(window.parent!==window){window.parent.postMessage({type:"workdash.browser.blank",href:location.pathname+location.search},"*");}',
    '}catch(e){}},4000);}catch(e){}',
    'window.__wdProxy={prefix:P,token:T,upstream:U,document:D,map:m};',
    '})();</script>',
  ];
  return parts.join('');
}

function injectIntoHead(html, context) {
  const tag = `<base href="${context.base}">` + shimScript(context);
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  const htmlTag = /<html\b[^>]*>/i.exec(html);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return `${html.slice(0, at)}<head>${tag}</head>${html.slice(at)}`;
  }
  // A body-only fragment still needs the base, or its relative URLs resolve
  // against the proxy path literally.
  return `<head>${tag}</head>${html}`;
}

/**
 * Rewrite markup outside script/style/comment regions. The tag text of a
 * `<script src>` / `<style>` element is still rewritten — only its body is left
 * untouched.
 */
function mapMarkup(html, context) {
  let out = '';
  let cursor = 0;
  RAW_REGION_PATTERN.lastIndex = 0;
  let match;
  while ((match = RAW_REGION_PATTERN.exec(html))) {
    out += rewriteAttributes(html.slice(cursor, match.index), context);
    if (match[1]) {
      out += rewriteAttributes(match[1], context) + match[2] + match[3];
    } else if (match[4]) {
      out += rewriteAttributes(match[4], context) + match[5] + match[6];
    } else {
      out += match[7];
    }
    cursor = match.index + match[0].length;
  }
  out += rewriteAttributes(html.slice(cursor), context);
  return out;
}

/**
 * Transform an upstream HTML document so it stays inside the proxy.
 * @param {string} html
 * @param {{origin:string,token:string,base:string,documentUrl:string,selfOrigin:string}} context
 * @returns {string}
 */
export function rewriteHtml(html, context) {
  if (typeof html !== 'string' || !html || !context) return html;
  return injectIntoHead(mapMarkup(html, context), context);
}

/**
 * `url()` in a proxied stylesheet. Relative values already resolve against the
 * stylesheet's own proxy path, so only absolute/root-relative ones move.
 */
/**
 * `url()` inside a CSS string, resolved against the document being rewritten.
 *
 * `bare` is for inline `style="…"` attributes: the value goes back into markup
 * inside double quotes, so a rewritten `url("…")` would close the attribute.
 * A proxied path has no whitespace, quotes or parentheses, so it can travel
 * unquoted — which is legal CSS and keeps the markup intact.
 */
function rewriteCssInContext(context, css, bare) {
  if (typeof css !== 'string' || !css || css.indexOf('url(') === -1) return css;
  return css.replace(
    /url\(\s*("([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/giu,
    (match, _all, double, single, bareValue) => {
      const value = (double ?? single ?? bareValue ?? '').trim();
      if (!value || value.startsWith('data:')) return match;
      const proxied = toProxied(value, context);
      if (!proxied) return match;
      return bare && !/["'()\s]/.test(proxied) ? `url(${proxied})` : `url("${proxied}")`;
    },
  );
}

export function rewriteCssUrls(session, css, documentUrl) {
  if (typeof css !== 'string' || !css) return css;
  let context;
  try {
    context = buildRewriteContext(session, documentUrl, '');
  } catch {
    return css;
  }
  return rewriteCssInContext(context, css, false);
}
