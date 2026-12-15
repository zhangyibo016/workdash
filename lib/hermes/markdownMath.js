/**
 * lib/hermes/markdownMath.js — 把 `\( \)` / `\[ \]` 归一成 `$` / `$$`。
 *
 * 为什么需要：KaTeX（remark-math）只认美元号定界符，而模型很爱输出 LaTeX 的
 * 另一套写法 `\(E=mc^2\)`、`\[\int_0^1 x\,dx\]`。不做归一，用户看到的就是一串
 * 反斜杠源码——正是「回答数学公式，就要变成公式」这条要求会被打回的地方。
 *
 * 块级必须让 `$$` 各自独占一行：实测单行 `$$x$$` 被 remark-math 当进行内公式
 * （渲染结果没有 .katex-display，居中与断行都跟着行内走），只有
 * 开栏 `$$` 在行首、闭栏 `$$` 在另一行才会进 flowMath。所以 `\[..\]` 一律拆成
 * 独立段落——它本来就该是块级展示公式。
 *
 * 纪律：代码区不参与归一，否则 `const re = /\(foo\)/` 这种正则会坏掉。代码区有两类：
 * 围栏代码块（``` / ~~~，流式输出时可能还没闭合，也要一路保护到结尾）和行内代码
 * （`code`，反斜杠数须与闭合侧一致）。
 *
 * 已知取舍：散文里用 `\[必需\]` 表示「转义方括号」的写法会被当成块级公式。
 * 与模型输出的公式相比这种用法极少，宁可误判成公式也不要漏掉公式。
 */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,}) {0,3}$/;
const BLOCK_MATH = /\\\[([\s\S]*?)\\\]/g;
const INLINE_MATH = /\\\(.*?\\\)/g;
// 单独占一行的 `$$...$$`：remark-math 会把它当成**行内**公式（不会生成
// .katex-display），于是块级公式不居中、上下没有间距，长公式还会跟着正文
// 一起换行。把它拆成上下两行围栏才是真正的 display 模式。
const DISPLAY_MATH_LINE = /^[ \t]*\$\$([^\n$]*?)\$\$[ \t]*$/gm;

/** 按行切但不丢分隔符，拼回去就是原文，方便做无损替换。 */
function toLines(text) {
  return text.split(/(?<=\n)/);
}

/**
 * 切成代码段 / 非代码段。
 * @returns {Array<{code: boolean, value: string}>}
 */
export function splitCodeRegions(text) {
  if (typeof text !== 'string' || text === '') {
    return [{ code: false, value: text ?? '' }];
  }

  const fenceRegions = [];
  const lines = toLines(text);
  let offset = 0;
  let open = null; // { marker, startOffset }

  for (const line of lines) {
    const trimmed = line.replace(/\n$/, '');
    if (open) {
      const close = trimmed.match(FENCE_CLOSE);
      if (
        close &&
        close[1][0] === open.marker[0] &&
        close[1].length >= open.marker.length
      ) {
        fenceRegions.push({
          start: open.startOffset,
          end: offset + line.length,
        });
        open = null;
      }
    } else {
      const start = trimmed.match(FENCE_OPEN);
      if (start) open = { marker: start[1], startOffset: offset };
    }
    offset += line.length;
  }
  // 流式中围栏还没闭合：从开栏到文末都算代码
  if (open) fenceRegions.push({ start: open.startOffset, end: text.length });

  const segments = [];
  let cursor = 0;
  for (const region of fenceRegions) {
    if (region.start > cursor) {
      segments.push(...scanInlineCode(text.slice(cursor, region.start)));
    }
    segments.push({ code: true, value: text.slice(region.start, region.end) });
    cursor = region.end;
  }
  if (cursor < text.length) {
    segments.push(...scanInlineCode(text.slice(cursor)));
  }
  return segments.length > 0 ? segments : [{ code: false, value: text }];
}

/** 在非代码文本里识别行内代码跨度（反斜杠转义的反引号不处理，实际极罕见）。 */
function scanInlineCode(text) {
  if (!text.includes('`')) return [{ code: false, value: text }];

  const out = [];
  let buf = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      buf += text[i];
      i += 1;
      continue;
    }
    let ticks = 0;
    while (text[i + ticks] === '`') ticks += 1;
    const run = '`'.repeat(ticks);
    const close = text.indexOf(run, i + ticks);
    if (close === -1) {
      // 没闭合：CommonMark 也按普通字符处理
      buf += run;
      i += ticks;
      continue;
    }
    if (buf) {
      out.push({ code: false, value: buf });
      buf = '';
    }
    out.push({ code: true, value: text.slice(i, close + ticks) });
    i = close + ticks;
  }
  if (buf) out.push({ code: false, value: buf });
  return out;
}

/** 只替换非代码段里的定界符。 */
export function normalizeMathDelimiters(text) {
  if (typeof text !== 'string' || text === '') return text;
  // 快路径：没有反斜杠括号、也没有 $$ 就不必走状态机（每条流式消息都会调这里）
  if (
    !text.includes('\\(') &&
    !text.includes('\\[') &&
    !text.includes('$$')
  ) {
    return text;
  }

  return splitCodeRegions(text)
    .map((segment) => {
      if (segment.code) return segment.value;
      return segment.value
        .replace(BLOCK_MATH, (match, body) => `\n$$\n${body.trim()}\n$$\n`)
        .replace(INLINE_MATH, (match) => `$${match.slice(2, -2)}$`)
        .replace(
          DISPLAY_MATH_LINE,
          (match, body) => `\n$$\n${body.trim()}\n$$\n`,
        );
    })
    .join('');
}
