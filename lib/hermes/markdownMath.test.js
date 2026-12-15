import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  normalizeMathDelimiters,
  splitCodeRegions,
} from '@/lib/hermes/markdownMath';

test('归一：\\( \\) 变行内公式，\\[ \\] 变块级公式', () => {
  assert.equal(
    normalizeMathDelimiters('质能方程 \\(E=mc^2\\) 很有名'),
    '质能方程 $E=mc^2$ 很有名',
  );
  // 块级必须把 $$ 拆到独立行：单行 $$..$$ 会被 remark-math 当行内公式
  assert.equal(
    normalizeMathDelimiters('\\[\\int_0^1 x\\,dx\\]'),
    '\n$$\n\\int_0^1 x\\,dx\n$$\n',
  );
  assert.equal(
    normalizeMathDelimiters('前面一句话 \\[a+b\\] 后面一句话'),
    '前面一句话 \n$$\na+b\n$$\n 后面一句话',
  );
});

test('已经是美元号的写法不动，避免二次包裹', () => {
  const text = '行内 $x^2$ 保持不变';
  assert.equal(normalizeMathDelimiters(text), text);
  // 行内 $..$ 也不能被当成块级
  assert.equal(normalizeMathDelimiters('前面 $a+b$ 后面'), '前面 $a+b$ 后面');
});

test('单独一行的 $$...$$ 拆成围栏，进入块级 display 模式', () => {
  assert.equal(
    normalizeMathDelimiters('$$E=mc^2$$'),
    '\n$$\nE=mc^2\n$$\n',
  );
  assert.equal(
    normalizeMathDelimiters('前一句\n  $$\\int_0^1 x\\,dx$$  \n后一句'),
    '前一句\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n后一句',
  );
  // 混在正文里的 $$..$$ 不动：拆成块会把一句话劈成三段
  assert.equal(
    normalizeMathDelimiters('公式 $$E=mc^2$$ 结束'),
    '公式 $$E=mc^2$$ 结束',
  );
});

test('代码区里的 $$...$$ 也不动', () => {
  const text = '```\n$$x$$\n```';
  assert.equal(normalizeMathDelimiters(text), text);
});

test('没有反斜杠定界符时原样返回（流式每条都调，必须便宜）', () => {
  const text =
    '普通回答，含 (括号) 与 [方括号]\n\n| A | B |\n| - | - |\n| 1 | 2 |';
  assert.equal(normalizeMathDelimiters(text), text);
});

test('代码区一律不动：围栏块、未闭合围栏、行内代码', () => {
  const fenced = [
    '说明 \\(a\\)',
    '```js',
    'const re = /\\(foo\\)/;',
    '```',
    '尾 \\(b\\)',
  ].join('\n');
  const out = normalizeMathDelimiters(fenced);
  assert.ok(out.includes('/\\(foo\\)/'), '围栏里的正则不能被改');
  assert.ok(out.includes('说明 $a$'), '围栏外要改');
  assert.ok(out.includes('尾 $b$'), '围栏外要改');

  // 流式输出时围栏常常还没闭合：从开栏到文末都不能改
  const streaming = ['\\(x\\)', '```python', 'print("\\(y\\)")'].join('\n');
  const streamed = normalizeMathDelimiters(streaming);
  assert.ok(streamed.includes('$x$'), '代码块之前照常归一');
  assert.ok(streamed.includes('print("\\(y\\)")'), '未闭合围栏内保持原样');

  const inlineCode = '看 `\\(not math\\)` 这里 \\(real\\)';
  assert.equal(
    normalizeMathDelimiters(inlineCode),
    '看 `\\(not math\\)` 这里 $real$',
  );
});

test('splitCodeRegions：拼回去必须无损，代码标记要准', () => {
  const text = 'A\n```js\ncode\n```\nB `x` C\n';
  const regions = splitCodeRegions(text);
  assert.equal(regions.map((r) => r.value).join(''), text);
  const codeText = regions
    .filter((r) => r.code)
    .map((r) => r.value)
    .join('|');
  assert.ok(codeText.includes('code'), '围栏内容标为代码');
  assert.ok(codeText.includes('`x`'), '行内代码标为代码');
});

test('边界：空串、非字符串、只有开栏没有闭栏', () => {
  assert.equal(normalizeMathDelimiters(''), '');
  assert.equal(normalizeMathDelimiters(null), null);
  assert.equal(normalizeMathDelimiters(undefined), undefined);
  assert.equal(normalizeMathDelimiters('```\\(x\\)'), '```\\(x\\)');
});
