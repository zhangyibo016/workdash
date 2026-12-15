/**
 * 云谷的 taskDescription 是老师手写的任意 HTML。
 *
 * 之前它被塞进一个 sandbox iframe 里渲染（无 allow-scripts，脚本失效），但代价是
 * 自带一整套浅色样式，在纯黑界面中间就是一大块白。现在改成直接渲染进页面，文字
 * 继承应用的深色主题，所以必须消毒 —— 外部内容不能直接 dangerouslySetInnerHTML。
 *
 * 做法：用 DOMParser 解析后走一遍，只重建白名单里的标签和属性。两个关键取舍：
 *   1. 丢掉 style 属性。原文有 31 处内联 background / color，保留它们就等于把
 *      白底和彩色文字原样搬进深色界面里，这正是「还是白色」的根因。
 *   2. 丢掉所有 on* 事件和 javascript: URL。没有脚本能跑，但属性本身也不该留。
 *
 * 只能在浏览器里用（依赖 DOMParser）。调用方是客户端组件，没问题。
 */

const ALLOWED_TAGS = new Set([
  'p', 'br', 'div', 'span', 'article', 'section',
  'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup', 'mark', 'small',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code', 'kbd', 'samp',
  'a', 'img', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'col', 'colgroup',
  'hr', 'wbr',
]);

// 整个连内容一起丢掉，而不是只丢标签
const DROP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet',
  'link', 'meta', 'base', 'form', 'input', 'button', 'select', 'option', 'textarea',
  'svg', 'math', 'noscript', 'template', 'canvas', 'audio', 'video', 'source', 'track',
]);

// 每类标签允许保留的属性。刻意不含 style / class / id。
const ALLOWED_ATTRS = {
  a: ['href', 'title'],
  img: ['src', 'alt', 'width', 'height'],
  td: ['colspan', 'rowspan'],
  th: ['colspan', 'rowspan', 'scope'],
  col: ['span'],
  colgroup: ['span'],
  ol: ['start', 'type'],
};

const VOID_TAGS = new Set(['br', 'img', 'hr', 'wbr', 'col']);

// 只放行不会产生脚本或外联的协议
// 只放行不会产生脚本或外联的协议，相对路径限制为 / ./ ../
//
// 关键在 (?![\\/])：协议相对地址 //evil.com 形似根相对路径，但 `\.{0,2}` 能匹配
// 零个点，所以只写 /[./] 前缀是挡不住它的，必须显式排除斜杠后面紧跟另一条斜杠
// 或反斜杠的情况（//、/\、\/、\\ 浏览器都会当成 // 指向外部站点）。
const SAFE_URL = /^(?:https?:|mailto:|tel:|#|\.{0,2}\/(?![\\/]))/i;

/* ---------------------------------------------------------------------------
 * 原文的批注：彩色文字 + 高亮底色（老师用 #fbeeb8 之类的荧光笔色，还有红/橙/紫
 * 的文字标注）。这些 style 之前被一并丢掉了，批注也就没了。
 *
 * 这里只把 color / background 放回来，而且只收「字面颜色」：url() 能拉外部资源、
 * expression() 能执行代码、var() 能引用未定义值，全部拒掉。剩下的色值也不是原样
 * 照搬 —— 原文是给白底设计的，#000000 文字在纯黑卡片上会直接消失，#F7F9FA 表格底
 * 又是刺眼的白块。
 *
 * 处理办法：保留色相和饱和度，只把明度钳到深底可读的区间。批注「是哪一类」的信息
 * 完整保留，「在深色界面上能不能看清」由主题决定。
 *
 * 输出只有两种形态：严格的 #rrggbb 字面量，和 --hl-fg / --hl-bg 两个自定义属性。
 * 注意 style 里的值全部由本文件自己生成，不含任何原文片段。
 * ------------------------------------------------------------------------ */

const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC_COLOR = /^rgba?\(\s*([+-]?[\d.]+%?)\s*[,\s]\s*([+-]?[\d.]+%?)\s*[,\s]\s*([+-]?[\d.]+%?)\s*(?:[,/]\s*([+-]?[\d.]+%?)\s*)?\)$/i;

function parseColor(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (HEX_COLOR.test(raw)) {
    const h = raw.slice(1);
    const full = h.length <= 4 ? h.split('').map((c) => c + c).join('') : h.slice(0, 6);
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ];
  }
  const m = FUNC_COLOR.exec(raw);
  if (!m) return null;
  const chan = (t) => {
    const s = m[t];
    if (s == null) return null;
    return s.endsWith('%') ? Math.round((parseFloat(s) / 100) * 255) : Math.round(parseFloat(s));
  };
  const parts = [chan(1), chan(2), chan(3)];
  if (parts.some((n) => n == null || Number.isNaN(n))) return null;
  return parts.map((n) => Math.max(0, Math.min(255, n)));
}

function rgbToHsl([r, g, b]) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return [h, s, l];
}

function hueToRgb(p, q, t) {
  let x = t;
  if (x < 0) x += 1;
  if (x > 1) x -= 1;
  if (x < 1 / 6) return p + (q - p) * 6 * x;
  if (x < 1 / 2) return q;
  if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
  return p;
}

function hslToRgb([h, s, l]) {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hueToRgb(p, q, h + 1 / 3), hueToRgb(p, q, h), hueToRgb(p, q, h - 1 / 3)]
    .map((v) => Math.max(0, Math.min(255, Math.round(v * 255))));
}

const clamp01 = (n) => Math.max(0, Math.min(1, n));

function toHex([r, g, b]) {
  // 必须先取整：对 0..1 的浮点直接 toString(16) 会得到 "0.e6e6e6e6" 这种展开
  return `#${[r, g, b]
    .map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0'))
    .join('')}`;
}

// 批注文字：明度太低会消失在深底上，钳到 0.62–0.9。
// 无彩色（#000000 / #fff）不承载批注信息 —— 原文里那是平台默认正文的颜色，
// 照搬会在深底上隐形，直接不输出这条声明，让它继承主题的银白正文色。
function adaptForeground(rgb) {
  const [h, s, l] = rgbToHsl(rgb);
  if (s < 0.08) return null;
  return toHex(hslToRgb([h, s, Math.max(0.62, Math.min(0.9, l))]));
}

// 高亮底色：太高就是刺眼白块，太低就看不出是底色，钳到 0.42–0.72。
// 饱和度不抬 —— 抬了会给中性底色染上一层原文没有的色相，可见性靠明度下限保证。
function adaptBackground(rgb) {
  const [h, s, l] = rgbToHsl(rgb);
  if (s < 0.06) return toHex(hslToRgb([0, 0, Math.max(0.42, Math.min(0.72, l))]));
  return toHex(hslToRgb([h, Math.min(0.85, s), Math.max(0.42, Math.min(0.72, l))]));
}

// 返回形如 ['--hl-fg:#e0a0a0'] 的声明数组，空数组表示没有可用批注色。
// 元素上有批注时，值由 adapt* 生成，不是原文。
function extractHighlightStyle(styleValue) {
  const decls = [];
  for (const decl of String(styleValue || '').split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const val = decl.slice(i + 1).trim();
    if (!val) continue;
    if (prop === 'color') {
      const rgb = parseColor(val);
      const fg = rgb ? adaptForeground(rgb) : null;
      if (fg) decls.push(`--hl-fg:${fg}`);
    } else if (prop === 'background-color' || prop === 'background') {
      // background 是简写，可能是 url() / 渐变 / 定位值；只认纯色
      if (/url\(|image-set|element\(|var\(|calc\(|attr\(|expression/i.test(val)) continue;
      if (val.includes('(') && !/^rgba?\(/i.test(val)) continue;
      const rgb = parseColor(val);
      const bg = rgb ? adaptBackground(rgb) : null;
      if (bg) decls.push(`--hl-bg:${bg}`);
    }
  }
  return decls;
}

function escapeText(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(value) {
  return escapeText(value).replace(/"/g, '&quot;');
}

function safeUrl(value) {
  const trimmed = String(value || '').trim();
  // 协议相对地址 //evil.com 不在白名单里会被拒掉
  return SAFE_URL.test(trimmed) ? trimmed : null;
}

// 云谷原文里的图片要么要求浏览器能直连 OSS，要么要求带云谷 cookie，两条在
// workdash 的域里都走不通。把绝对地址的图片改写进 /api/yungu/image 同源代理，
// 由服务端带会话去取；相对路径与代理管不了的域保持原样。
const PROXY_IMAGE_HOSTS = new Set([
  'task.yungu.org',
  'assets.yungu.org',
  'yungu-public.oss-cn-hangzhou.aliyuncs.com',
  'yungu-common.oss-cn-hangzhou.aliyuncs.com',
]);

function imgSrc(url) {
  try {
    const u = new URL(url, location.origin);
    if (u.protocol === 'https:' && PROXY_IMAGE_HOSTS.has(u.host)) {
      return `/api/yungu/image?u=${encodeURIComponent(u.toString())}`;
    }
  } catch {
    /* 解析不了就原样 */
  }
  return url;
}

function cleanAttrs(el, tag) {
  const allowed = ALLOWED_ATTRS[tag];
  const out = [];
  // 高亮和批注色从 style 里挑出来单独重算，明度按深色主题钳过
  const hl = extractHighlightStyle(el.getAttribute('style'));
  if (hl.length) out.push(`style="${hl.join(';')}"`);
  if (allowed) {
    for (const name of allowed) {
      if (!el.hasAttribute(name)) continue;
      const raw = el.getAttribute(name);
      if (name === 'href' || name === 'src') {
        let url = safeUrl(raw);
        // 图片给个固定的 alt 兜底，免得到浏览器位置占位符
        if (!url) {
          if (name === 'img') out.push('alt=""');
          continue;
        }
        if (name === 'src' && tag === 'img') url = imgSrc(url);
        out.push(`${name}="${escapeAttr(url)}"`);
        if (name === 'src' && tag === 'img') {
          out.push('loading="lazy"', 'decoding="async"');
        }
        continue;
      }
      out.push(`${name}="${escapeAttr(raw)}"`);
    }
  }
  const attrs = out.filter(Boolean).join(' ');
  if (tag === 'a') {
    // 原文里的链接要能在新标签打开
    return ` ${attrs} target="_blank" rel="noopener noreferrer nofollow"`;
  }
  return attrs ? ` ${attrs}` : '';
}

function walk(node) {
  let html = '';
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      html += escapeText(child.nodeValue);
      continue;
    }
    if (child.nodeType !== 1) continue;

    const tag = child.tagName.toLowerCase();
    if (DROP_TAGS.has(tag)) continue;

    // 不在白名单的标签（例如 <font>、自定义标签）不保留标签本身，只留文字
    if (!ALLOWED_TAGS.has(tag)) {
      html += walk(child);
      continue;
    }

    const attrs = cleanAttrs(child, tag);
    if (VOID_TAGS.has(tag)) {
      html += `<${tag}${attrs}>`;
      continue;
    }
    html += `<${tag}${attrs}>${walk(child)}</${tag}>`;
  }
  return html;
}

/**
 * @param {string} html 云谷原文
 * @returns {string} 可安全交给 dangerouslySetInnerHTML 的 HTML
 */
export default function sanitizeRequirementHtml(html) {
  const source = typeof html === 'string' ? html : '';
  if (!source.trim()) return '';
  if (typeof DOMParser === 'undefined') {
    // 只可能在 SSR 阶段发生；这里退化成纯文本，宁可少样式也不能不安全
    return `<p>${escapeText(source.replace(/<[^>]*>/g, ' '))}</p>`;
  }
  const doc = new DOMParser().parseFromString(`<body>${source}</body>`, 'text/html');
  return walk(doc.body);
}
