'use client';

import 'katex/dist/katex.css';
import { isValidElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import Link from 'next/link';
import CodeBlock from '@/components/ui/CodeBlock';
import { cn } from '@/lib/utils';
import { normalizeMathDelimiters } from '@/lib/hermes/markdownMath';
import { createRehypeMathCache } from '@/lib/hermes/rehypeMathCache';
import { warmUpKatexFonts } from '@/lib/hermes/katexFonts';
import streamRevealPlugin from '@/lib/hermes/streamReveal';
import { vaultViewerHref } from '@/lib/hermes/markdownLinks';

/* 全站唯一的 Markdown 渲染入口：聊天气泡、工作区文件预览、抽屉预览都走这里。
 *
 * 它存在的理由就是历史上这三处各自翻过车：
 *
 * 1. 排版。MessageBubble / WorkspacePanel / FilePreviewDrawer 以前各自
 *    `import ReactMarkdown` 并写死 `prose prose-sm max-w-none`，那是
 *    @tailwindcss/typography 的类 —— 而这个插件根本没装。于是所有 prose-* 都是
 *    空类：段落没有间距、表格没有边框、列表没有缩进，AI 输出的表格在用户眼里
 *    就是「一坨竖线，没变成表格」。样式现在只有 app/globals.css 里的
 *    `.markdown-prose` 一份，类名和实现在这里对齐。
 *
 * 2. 宽表。不能靠 `.markdown-prose table { display: block; white-space: nowrap }`
 *    横滚：display:block 之后 <table> 退出表格布局，列宽按内容算不准，遇到宽表
 *    就被外层 overflow-hidden 一刀切掉右半边。改成外层 div 承担滚动，
 *    table 保持原生 display:table（见下面 components.table）。
 *
 * 3. 公式。KaTeX 只认 `$` / `$$`，而模型很爱写 `\(...\)` / `\[...\]`；先过
 *    normalizeMathDelimiters（代码区不动）。KaTeX 一律 throwOnError:false ——
 *    模型写的 LaTeX 经常不合法，解析失败也不能把整条回答吞掉，宁可留一段红字
 *    源码让用户自己核对。
 *
 * 4. 复制。KaTeX 每个公式渲染两遍（HTML 字形 + 隐藏的 MathML），直接框选
 *    复制会把两套一起抄进剪贴板，粘出来一行一个字符、版式全散。所以这里
 *    接管 copy：公式换成 TeX 源码（见下面 nodeToPlainText）。
 */

const KATEX_OPTIONS = {
  throwOnError: false,
  strict: 'ignore',
  errorColor: '#b91c1c', // 与 --error-strong 同色，渲染失败时是提示不是事故
};

// 站内链接（Hermes 给的 `/yungu/task/123`、「打开作业」这类）必须走 SPA，
// 不能整页刷新把会话打断；vault 里的 .md 链接先换成文件查看器地址；
// 其余（http(s)://、mailto: 等）保持新标签页打开。
function MarkdownAnchor({ href = '', node: _node, children, ...props }) {
  const resolved = vaultViewerHref(href) ?? href;
  if (typeof resolved === 'string' && resolved.startsWith('/')) {
    return (
      <Link href={resolved} {...props}>
        {children}
      </Link>
    );
  }
  return (
    <a href={resolved} target="_blank" rel="noreferrer noopener" {...props}>
      {children}
    </a>
  );
}

/* ── 围栏代码 ───────────────────────────────────────────────────
   react-markdown 会把块级代码渲染成 <pre><code class="language-x">…</code></pre>。
   在 <pre> 这一层截获：解析出语言和原始文本，交给 CodeBlock。
   `plot` 语言在这里变成交互函数图（components/ui/PlotBlock.js），
   `diagram` 变成几何/流程/统计示意图（components/ui/DiagramBlock.js），
   其余语言保持等宽代码块 + 复制按钮；行内 `code` 不受影响。 */
function MarkdownPre({ node: _node, children }) {
  const codeElement = Array.isArray(children) ? children[0] : children;
  if (!isValidElement(codeElement)) {
    return <pre>{children}</pre>;
  }
  const className = codeElement.props?.className || '';
  const language = /language-([\w-]+)/.exec(className)?.[1]?.toLowerCase() || '';
  const raw = codeElement.props?.children;
  const code = String(Array.isArray(raw) ? raw.join('') : (raw ?? '')).replace(
    /\n$/,
    '',
  );
  return <CodeBlock language={language} code={code} />;
}

const baseComponents = {
  a: MarkdownAnchor,
  pre: MarkdownPre,
  table: ({ node: _node, ...props }) => (
    <div className="md-table-scroll scrollbar-thin">
      <table {...props} />
    </div>
  ),
};

/* ── 复制公式 ─────────────────────────────────────────────────────
   KaTeX 把每个公式渲染两遍：视觉上是 HTML 字形，语义上是藏在
   .katex-mathml 里的 MathML。直接框选复制，剪贴板会同时拿到两套
   —— 粘出来是「(\nv\n0\n2\nsin…」这种一行一个字符的乱码，粘贴到
   笔记里版式全散。所以在复制时接管一次：每棵 .katex 换成它自己的
   TeX 源码（MathML 的 <annotation encoding="application/x-tex">），
   块级公式用 $$ 包、行内用 $ 包，其余按段落/标题/列表/表格还原成
   换行和制表符。选区里没有公式时完全放行，不干扰普通复制。 */
const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION',
  'TABLE', 'TBODY', 'TFOOT', 'THEAD', 'TR', 'UL',
]);

function katexSource(element) {
  // 公式的隐藏 MathML 已被移除（滚动性能），TeX 源码挂在 data-wd-tex 上。
  const holder = element.matches?.('[data-wd-tex]')
    ? element
    : element.querySelector?.('[data-wd-tex]');
  const stored = (holder?.getAttribute('data-wd-tex') || '').trim();
  const annotation = element.querySelector(
    'annotation[encoding="application/x-tex"]',
  );
  const tex = stored || (annotation?.textContent || '').trim();
  if (!tex) return null;
  // 块级公式（.katex-display）单独成行，粘回 Markdown 还能重新渲染成公式
  const display =
    element.classList.contains('katex-display') ||
    Boolean(element.closest('.katex-display'));
  return display ? `\n$$\n${tex}\n$$\n` : `$${tex}$`;
}

function nodeToPlainText(node) {
  let text = '';
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      text += child.nodeValue;
      continue;
    }
    if (child.nodeType !== 1) continue;
    const element = child;
    if (
      element.classList.contains('katex') ||
      element.classList.contains('katex-display')
    ) {
      const tex = katexSource(element);
      if (tex) {
        text += tex;
        continue;
      }
      // 拿不到 TeX（例如只框到半个公式）就退化成字形文本，至少不把
      // 藏起来的 MathML 抄进去
      text += element.textContent || '';
      continue;
    }
    if (element.tagName === 'BR') {
      text += '\n';
      continue;
    }
    if (element.tagName === 'TD' || element.tagName === 'TH') {
      text += `${nodeToPlainText(element).trim()}\t`;
      continue;
    }
    const block = BLOCK_TAGS.has(element.tagName);
    const inner = nodeToPlainText(element);
    if (!block) {
      text += inner;
      continue;
    }
    if (text && !text.endsWith('\n')) text += '\n';
    text += inner;
    if (!text.endsWith('\n')) text += '\n';
  }
  return text;
}

/** 选中的内容里含公式就改写成纯文本；否则返回 null，走浏览器默认复制。 */
function selectionPlainText(root) {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  if (!root.querySelector('.katex')) return null;
  const holder = document.createElement('div');
  holder.appendChild(range.cloneContents());
  if (!holder.querySelector('.katex')) return null;
  const text = nodeToPlainText(holder)
    .replace(/\t+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || null;
}

// 公式缓存插件始终启用：流式输出每 80ms 整段重 parse，全部命中缓存时
// 会完全跳过 rehype-katex；只有新出现的公式才真正跑一次 KaTeX。
const rehypeMath = createRehypeMathCache(rehypeKatex, KATEX_OPTIONS);

// 插件数组必须稳定：ReactMarkdown 每次渲染都会重新建 processor，
// 但稳定的引用至少能让下面 useMemo 的依赖判断成立，避免无谓重 parse。
const REMARK_PLUGINS = [[remarkGfm, { singleTilde: false }], remarkMath];
const REHYPE_PLUGINS = [rehypeMath];
const REHYPE_PLUGINS_STREAM = [rehypeMath, streamRevealPlugin];

// 聊天页的 JS chunk 一执行就开始下载 KaTeX 字体：会话 bootstrap 通常要
// 1-3 秒，等历史消息渲染出来时字体已就绪，滚动不会再有「公式空白」。
if (typeof window !== 'undefined') warmUpKatexFonts();

export default function Markdown({ children, className, components, streamReveal = false }) {
  const rootRef = useRef(null);
  // 兜底：模块求值时 CSS 可能还没注入（字体面为 0），挂载后再试一次。
  useEffect(() => {
    warmUpKatexFonts();
  }, []);

  const merged = useMemo(
    () => (components ? { ...baseComponents, ...components } : baseComponents),
    [components],
  );
  // 流式中才挂逐词显现插件：历史消息零额外开销、零 span。
  const rehypePlugins = streamReveal ? REHYPE_PLUGINS_STREAM : REHYPE_PLUGINS;
  const source = useMemo(
    () => normalizeMathDelimiters(String(children ?? '')),
    [children],
  );

  const handleCopy = useCallback((event) => {
    if (!event.clipboardData || !rootRef.current) return;
    const text = selectionPlainText(rootRef.current);
    if (!text) return; // 没选中公式：保持浏览器默认行为（含富文本）
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  }, []);

  // 内容没变就不重新走 remark/rehype/react-markdown（父组件因其他状态
  // 重渲染时，历史消息的 Markdown 不应该再 parse 一遍）。
  const rendered = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        components={merged}
      >
        {source}
      </ReactMarkdown>
    ),
    [source, rehypePlugins, merged],
  );

  // 块级公式默认不创建横向滚动容器：只有真的超宽时才加 .md-math-wide。
  // 原来每个 .katex-display 都是 overflow-x:auto，一个几百公式的会话会
  // 多出几百个嵌套滚动层，滚动/合成都要为它们付钱；实测这批公式里
  // 没有一个实际超宽。
  useLayoutEffect(() => {
    // 流式期间每 80ms 都在重渲染，别为了量宽度反复触发布局；
    // 等流式结束（streamReveal 翻回 false）再统一量一次。
    if (streamReveal) return;
    const root = rootRef.current;
    if (!root) return;
    const displays = root.querySelectorAll('.katex-display');
    for (const display of displays) {
      const wide = display.scrollWidth > display.clientWidth + 1;
      display.classList.toggle('md-math-wide', wide);
    }
  }, [rendered, source, streamReveal]);

  return (
    <div ref={rootRef} className={cn('markdown-prose', className)} onCopy={handleCopy}>
      {rendered}
    </div>
  );
}
