/**
 * 流式输出的「逐词显现」rehype 插件。
 *
 * 为什么不用 span 包原始 Markdown 文本：那样会把 `**粗体**`、`- 列表`、
 * 代码围栏全部撕碎，语法直接失效。这里在 Markdown → hast 解析完之后才动手，
 * 只改写普通的 text 节点，结构（列表/表格/代码块/公式）完全不受影响。
 *
 * 只处理**末尾**一小段（默认 800 字符）：前面已经稳定显示的文字保持纯文本，
 * 避免长回答产生上万个 span 拖垮主线程。React 按索引复用已有 span，
 * 因此每条新 token 只会让新增的词播一次动画。
 */

const TAIL_CHARS = 800;

const EXCLUDED_TAGS = new Set(['code', 'pre', 'math']);

function isExcluded(node) {
  if (node.type !== 'element') return false;
  if (EXCLUDED_TAGS.has(node.tagName)) return true;
  const cls = node.properties?.className;
  if (Array.isArray(cls) && cls.some((c) => String(c).startsWith('katex'))) {
    return true;
  }
  return false;
}

function collectTextNodes(node, out) {
  if (!node || !Array.isArray(node.children)) return;
  node.children.forEach((child, index) => {
    if (child.type === 'text') {
      out.push({ parent: node, index, node: child });
    } else if (child.type === 'element' && !isExcluded(child)) {
      collectTextNodes(child, out);
    }
  });
}

// 切词：空白保持纯文本（不产生 span），拉丁词整体不拆（避免词中换行），
// 连续中日韩文字按 2 字一组切（中文本来就可以任意换行）。
function tokenize(value) {
  const tokens = [];
  const re = /(\s+)|([A-Za-z0-9_@#$%&*+\-/.:;'’"!?()[\]{}<>=~^|\\]+)|([^\sA-Za-z0-9]+)/g;
  let match;
  while ((match = re.exec(value)) !== null) {
    if (match[1]) {
      tokens.push({ text: match[1], animate: false });
    } else if (match[2]) {
      tokens.push({ text: match[2], animate: true });
    } else if (match[3]) {
      const run = match[3];
      for (let i = 0; i < run.length; i += 2) {
        tokens.push({ text: run.slice(i, i + 2), animate: true });
      }
    }
  }
  return tokens;
}

function makeSpan(text) {
  return {
    type: 'element',
    tagName: 'span',
    properties: { className: ['stream-word'] },
    children: [{ type: 'text', value: text }],
  };
}

export default function streamReveal() {
  return (tree) => {
    const nodes = [];
    collectTextNodes(tree, nodes);
    if (nodes.length === 0) return;

    const totalChars = nodes.reduce((n, entry) => n + entry.node.value.length, 0);
    const tailStart = Math.max(0, totalChars - TAIL_CHARS);

    let cursor = 0;
    for (const entry of nodes) {
      const value = entry.node.value;
      const nodeStart = cursor;
      cursor += value.length;
      const nodeEnd = cursor;
      if (nodeEnd <= tailStart) continue; // 完全在尾巴之外，保持原样

      const from = Math.max(0, tailStart - nodeStart);
      const head = value.slice(0, from);
      const tail = value.slice(from);
      const children = [];
      if (head) children.push({ type: 'text', value: head });
      for (const token of tokenize(tail)) {
        if (token.animate) children.push(makeSpan(token.text));
        else children.push({ type: 'text', value: token.text });
      }

      entry.parent.children[entry.index] = {
        type: 'element',
        tagName: 'span',
        properties: { className: ['stream-tail'] },
        children,
      };
    }
  };
}
