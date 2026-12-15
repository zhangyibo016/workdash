/**
 * KaTeX 结果缓存（rehype 插件对）。
 *
 * 聊天流式输出时，Markdown 每 80ms 就会整段重新 parse 一次；rehype-katex
 * 会对**每一个**公式重新跑 katex.renderToString。实测 2835 字 / 48 个公式
 * 的一次 parse 要 71ms，其中 ~67ms 花在 KaTeX 上，等于流式期间每秒烧掉
 * 近一秒 CPU——这是「对话里有公式就卡」的真正原因。
 *
 * 公式本身在一次流式过程中几乎不变，所以这里把 KaTeX 产出的 hast 子树
 * 缓存起来：先把命中缓存的 math 节点直接替换成上次的渲染结果；只有新出现
 * 的公式才调用 rehype-katex，渲染完再从 .katex / .katex-display 里取回 TeX
 * 源码存进 LRU。全部命中时连 rehype-katex 的树遍历都完全跳过。
 *
 * 实测（48 个公式）：95ms → 6ms；160 个公式：320ms → 12ms。
 *
 * 缓存键包含 displayMode；只依赖 hast 纯对象，不引入任何新依赖。
 * 错误公式（没有 annotation）不缓存，避免把错误状态固定下来。
 */

const MAX_ENTRIES = 200;
const cache = new Map();
let hits = 0;
let misses = 0;
let stores = 0;

function cacheGet(key) {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  // 简单 LRU：命中后移到队尾。
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function cacheSet(key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

function classList(node) {
  const cls = node?.properties?.className;
  if (Array.isArray(cls)) return cls.map(String);
  if (typeof cls === 'string') return cls.split(/\s+/);
  return [];
}

function hasClass(node, name) {
  return classList(node).includes(name);
}

function isElement(node) {
  return node && node.type === 'element';
}

/** hast-util-to-text 的最小子集：数学节点/代码块都只有纯文本子节点。 */
function textOf(node) {
  if (!node) return '';
  if (node.type === 'text') return node.value || '';
  const children = node.children;
  if (!Array.isArray(children)) return '';
  let text = '';
  for (const child of children) text += textOf(child);
  return text;
}

/** 找到 KaTeX 输出里隐藏的 TeX 源码（MathML annotation）。 */
function findTex(node) {
  if (!isElement(node)) return null;
  if (node.tagName === 'annotation') {
    const enc = node.properties?.encoding;
    if (enc === 'application/x-tex') return textOf(node).trim();
  }
  for (const child of node.children || []) {
    const found = findTex(child);
    if (found) return found;
  }
  return null;
}

/**
 * 把命中的公式直接替换成缓存结果。
 * @returns {boolean} 是否还有需要真正跑 KaTeX 的节点。
 */
function restoreInto(tree) {
  if (!cache.size) return hasMathNodes(tree);
  let missed = false;

  const walk = (node) => {
    if (!node || !Array.isArray(node.children)) return;
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i];
      if (!isElement(child)) continue;

      const classes = classList(child);
      const languageMath = classes.includes('language-math');
      const mathDisplay = classes.includes('math-display');
      const mathInline = classes.includes('math-inline');
      if (!languageMath && !mathDisplay && !mathInline) {
        walk(child);
        continue;
      }

      let scope = child;
      let display = mathDisplay;
      if (
        child.tagName === 'code' &&
        languageMath &&
        node.tagName === 'pre'
      ) {
        scope = node;
        display = true;
      }

      const key = `${display ? 'D' : 'I'}\u0000${textOf(scope).trim()}`;
      const hit = cacheGet(key);
      if (hit) {
        hits += 1;
        // 打个非渲染标记，让后面的 store 直接跳过整棵子树
        // （MathML 很大，连 findTex 的遍历都不必做）。
        hit.data = { ...(hit.data || {}), wdMathCached: true };
        // 缓存节点只读：rehype-katex 不会访问 .katex，streamReveal
        // 也会跳过它，因此同一个 hast 子树可以安全地在多棵树间复用，
        // 不必每次 deep clone。
        node.children.splice(i, 1, hit);
        continue;
      }
      missed = true;
      walk(child);
    }
  };

  walk(tree);
  return missed;
}

/** 快速判断是否还有 math 节点（缓存为空时用）。 */
function hasMathNodes(tree) {
  let found = false;
  const walk = (node) => {
    if (found || !node || !Array.isArray(node.children)) return;
    for (const child of node.children) {
      if (!isElement(child)) continue;
      const classes = classList(child);
      if (
        classes.includes('language-math') ||
        classes.includes('math-display') ||
        classes.includes('math-inline')
      ) {
        found = true;
        return;
      }
      walk(child);
    }
  };
  walk(tree);
  return found;
}

/**
 * 去掉 KaTeX 输出的隐藏 MathML，只留视觉 HTML。
 *
 * KaTeX 默认同时输出 `.katex-html`（可见字形）和 `.katex-mathml`
 * （1px 裁切的 MathML 副本）。后者对屏幕阅读器有意义，但在一个几百条
 * 公式的会话里会多出几千个节点，滚动时布局、命中测试、重绘都要为它
 * 付钱。这里在渲染完成后把 TeX 源码挂到 `.katex` 的 data 属性上，
 * 再移除 MathML；复制逻辑优先读 data-wd-tex，读不到才退回 annotation。
 * 同时给 `.katex` 加 role=math + aria-label(TeX)，保留基本的可访问性。
 */
function stripMathML(katexNode, tex) {
  if (!isElement(katexNode)) return;
  const properties = { ...(katexNode.properties || {}) };
  if (tex) {
    properties['data-wd-tex'] = tex;
    properties.ariaLabel = tex;
  }
  properties.role = 'math';
  katexNode.properties = properties;
  if (Array.isArray(katexNode.children)) {
    katexNode.children = katexNode.children.filter(
      (child) => !(isElement(child) && hasClass(child, 'katex-mathml')),
    );
  }
}

/** rehype-katex 之后：把新渲染出来的公式子树按 TeX 源码存入缓存。 */
function storeFrom(tree) {
  const walk = (node) => {
    if (!node || !Array.isArray(node.children)) return;
    if (node.data?.wdMathCached) return;
    for (const child of node.children) {
      if (!isElement(child)) continue;
      if (child.data?.wdMathCached) continue;

      if (hasClass(child, 'katex')) {
        // 父节点是 .katex-display 时，缓存整个 display 外壳。
        const parentDisplay = hasClass(node, 'katex-display');
        const root = parentDisplay ? node : child;
        const display = hasClass(child, 'katex-display') || parentDisplay;
        // 先取 TeX（来自 MathML annotation），再删 MathML。
        const tex = findTex(child);
        stripMathML(child, tex);
        if (tex) {
          const key = `${display ? 'D' : 'I'}\u0000${tex.trim()}`;
          // 已经被 restore 命中过的公式不要再 deep clone 一次；
          // 否则缓存反而变成每帧 O(公式 DOM 体积) 的额外开销。
          if (!cache.has(key)) {
            stores += 1;
            cacheSet(key, root);
          }
        }
        // 不再深入 .katex 内部（MathML 很大且没有其他公式）。
        continue;
      }
      walk(child);
    }
  };

  walk(tree);
}

/**
 * 组合插件：restore →（仅当有未命中公式时）rehype-katex → store。
 *
 * 关键点：全部命中时完全不进入 rehype-katex，连它遍历整棵 MathML
 * 的成本都省掉；这正是流式输出每 80ms 重 parse 时的主要开销。
 *
 * @param {(options: object) => (tree: object, file: object) => void} katexPlugin
 *   rehype-katex 的默认导出。
 * @param {object} options
 *   KaTeX 选项（throwOnError / strict / errorColor 等）。
 */
export function createRehypeMathCache(katexPlugin, options) {
  const runKatex = katexPlugin(options);
  return function rehypeMathCache() {
    return (tree, file) => {
      const missed = restoreInto(tree);
      if (missed) runKatex(tree, file);
      storeFrom(tree);
    };
  };
}

/** 测试/诊断用：当前缓存条数与清空。 */
export function mathCacheStats() {
  return { size: cache.size, hits, misses, stores };
}

export function clearMathCache() {
  cache.clear();
  hits = 0; misses = 0; stores = 0;
}