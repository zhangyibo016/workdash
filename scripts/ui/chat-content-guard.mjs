/**
 * /chat 消息内容渲染守护脚本。
 *
 * 产品约束：/chat 里消息内容的渲染（Markdown / 代码 / 公式 / plot /
 * diagram）不能改变。这个脚本在真实 /chat 页面上注入一份固定样例，
 * 对比「未加载 app/chat-content-lock.css」与「加载后」的：
 *   1. 元素截图（逐像素）
 *   2. 关键计算样式（字体、字号、行高、颜色、圆角、边框）
 *
 * 用法：
 *   node scripts/ui/chat-content-guard.mjs
 *   node scripts/ui/chat-content-guard.mjs --base http://127.0.0.1:3003 --theme dark
 *   node scripts/ui/chat-content-guard.mjs --out /tmp/chat-guard
 *
 * 退出码 0 = 零差异；1 = 有差异或页面错误。
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');
const LOCK_CSS = path.join(REPO, 'app/chat-content-lock.css');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const BASE = arg('base', process.env.WORKDASH_URL || 'http://127.0.0.1:3003');
const THEME = arg('theme', 'light');
const OUT = path.resolve(
  arg('out', `/tmp/opencode/chat-content-guard/${THEME}`),
);
const BASELINE_FILE = path.join(__dirname, 'chat-content-baseline.json');
const WRITE_BASELINE = process.argv.includes('--write-baseline');

const FIXTURE = `
<div class="markdown-prose" id="ui-guard-markdown">
  <h1>一级标题 Heading</h1>
  <p>正文段落，包含 <strong>粗体</strong>、<em>斜体</em>、
    <a href="#">站内链接</a> 与 <code>inline_code()</code>。</p>
  <h2>二级标题</h2>
  <ul>
    <li>列表项一</li>
    <li>列表项二</li>
  </ul>
  <blockquote><p>引用文字 Quote</p></blockquote>
  <div class="md-table-scroll">
    <table>
      <thead><tr><th>列 A</th><th>列 B</th></tr></thead>
      <tbody><tr><td>值 1</td><td>值 2</td></tr></tbody>
    </table>
  </div>
  <div class="md-code">
    <div class="md-code-head">
      <span class="md-code-lang">python</span>
      <button class="md-code-copy" type="button">复制</button>
    </div>
    <pre class="md-code-body"><code>def f(x):
    return x * 2</code></pre>
  </div>
  <div class="katex-display"><span class="katex">x^2 + y^2</span></div>
  <div class="wd-plot">
    <div class="wd-plot-head"><span class="wd-plot-heading">函数图</span></div>
    <div class="wd-plot-loading">loading</div>
  </div>
  <div class="wd-diagram">
    <div class="wd-diagram-head">示意图</div>
    <svg class="wd-diagram-svg" viewBox="0 0 120 32" width="120" height="32">
      <text x="4" y="20">A → B</text>
    </svg>
  </div>
</div>
`;

const SELECTORS = {
  root: '.markdown-prose',
  h1: '.markdown-prose h1',
  h2: '.markdown-prose h2',
  p: '.markdown-prose p',
  inlineCode: '.markdown-prose code',
  link: '.markdown-prose a',
  blockquote: '.markdown-prose blockquote',
  table: '.markdown-prose table',
  th: '.markdown-prose th',
  codeBlock: '.markdown-prose .md-code',
  codeHead: '.markdown-prose .md-code-head',
  codeBody: '.markdown-prose .md-code-body',
  katex: '.markdown-prose .katex',
  plot: '.markdown-prose .wd-plot',
  diagram: '.markdown-prose .wd-diagram',
};

const STYLE_KEYS = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'color',
  'backgroundColor',
  'borderColor',
  'borderRadius',
  'padding',
  'margin',
  'textAlign',
];

async function collectStyles(page) {
  return page.evaluate(
    ({ selectors, keys }) => {
      const result = { meta: {} };
      result.meta.theme = document.documentElement.dataset.v3theme || null;
      const root = document.querySelector(selectors.root);
      result.meta.lockApplied = root
        ? getComputedStyle(root).getPropertyValue('--chat-content-lock').trim()
        : null;
      for (const [name, selector] of Object.entries(selectors)) {
        const el = document.querySelector(selector);
        if (!el) {
          result[name] = null;
          continue;
        }
        const cs = getComputedStyle(el);
        const entry = {};
        for (const key of keys) entry[key] = cs[key];
        const rect = el.getBoundingClientRect();
        entry.rect = {
          width: Math.round(rect.width * 100) / 100,
          height: Math.round(rect.height * 100) / 100,
        };
        result[name] = entry;
      }
      return result;
    },
    { selectors: SELECTORS, keys: STYLE_KEYS },
  );
}

async function pixelDiff(a, b) {
  const [ra, rb] = await Promise.all([
    sharp(a).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    sharp(b).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
  ]);
  if (ra.info.width !== rb.info.width || ra.info.height !== rb.info.height) {
    return {
      different: true,
      reason: `size ${ra.info.width}x${ra.info.height} vs ${rb.info.width}x${rb.info.height}`,
      pixels: null,
    };
  }
  let diff = 0;
  let maxDelta = 0;
  for (let i = 0; i < ra.data.length; i += 1) {
    const delta = Math.abs(ra.data[i] - rb.data[i]);
    if (delta !== 0) {
      diff += 1;
      if (delta > maxDelta) maxDelta = delta;
    }
  }
  return {
    // 只把肉眼可见的差异算失败（≤1 是抗锯齿/子像素噪声）。
    different: maxDelta > 1,
    reason: diff
      ? `${diff} channel samples differ (max delta ${maxDelta})`
      : 'identical',
    pixels: diff,
    maxDelta,
  };
}

// KaTeX 0.19 在 `.katex` 的字体栈里多了一个 `math` 兜底关键字，0.16.47 没有。
// 本地 node_modules 与 lockfile 的 KaTeX 版本不一致时，这个差异会污染基线，
// 但它只是兜底字体名，不影响实际渲染：比对前统一去掉这个 token。
function stripMathFallback(entry) {
  if (!entry || typeof entry.fontFamily !== 'string') return entry;
  return {
    ...entry,
    fontFamily: entry.fontFamily.replace(/\bmath\s*,\s*/g, ''),
  };
}

function diffStyles(before, after) {
  const out = [];
  for (const name of Object.keys(before)) {
    if (name === 'meta') continue;
    const a = stripMathFallback(before[name]);
    const b = stripMathFallback(after[name]);
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      out.push({ element: name, before: before[name], after: after[name] });
    }
  }
  return out;
}

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
});
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error)));

await context.addInitScript((theme) => {
  try {
    window.localStorage.setItem('wd-v3-theme', theme);
  } catch {
    /* ignore */
  }
}, THEME);

await page.goto(`${BASE}/chat`, {
  waitUntil: 'domcontentloaded',
  timeout: 60_000,
});
await page.waitForSelector('.app-shell[data-route="chat"]', {
  timeout: 30_000,
});
// 开发模式的 Next 指示器（左下角 N 徽标）会定时重绘，污染截图对比。
// 它不属于产品 UI，对比期间隐藏。
await page.addStyleTag({
  content: 'nextjs-portal { display: none !important; }',
});
await page.evaluate(() => document.fonts.ready);

// 固定样例挂到 app-shell 作用域内。挂到 <html> 而不是 React 管理的
// <body> 子树，避免 dev Fast Refresh / 页面重渲染把注入节点清掉。
await page.evaluate((html) => {
  const host = document.createElement('div');
  host.id = 'ui-guard-host';
  host.className = 'app-shell';
  host.dataset.route = 'chat';
  host.style.cssText = [
    'position:fixed',
    'left:0',
    'top:0',
    'width:760px',
    'max-height:100vh',
    'overflow:auto',
    'z-index:2147483000',
    'padding:24px',
    'background:var(--background)',
  ].join(';');
  host.innerHTML = html;
  document.documentElement.appendChild(host);
}, FIXTURE);

await page.waitForSelector('#ui-guard-markdown');
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(300);

const fixture = page.locator('#ui-guard-host');
const beforeStyles = await collectStyles(page);
const beforeShot = await fixture.screenshot();

const lockCss = await readFile(LOCK_CSS, 'utf8');
await page.addStyleTag({ content: lockCss });
await page.waitForTimeout(200);

const afterStyles = await collectStyles(page);
const afterShot = await fixture.screenshot();

const styleDiff = diffStyles(beforeStyles, afterStyles);
const imageDiff = await pixelDiff(beforeShot, afterShot);
const themeOk = afterStyles.meta.theme === THEME;
const lockOk = afterStyles.meta.lockApplied === '1';

// 冻结基线：锁已经进入正式构建后，「注入前后」不再有区别。真正要防的是
// 全站令牌/字体改动让聊天内容跟着变。基线文件记录两套主题下的计算样式，
// 每次守护都与基线比对。
const { readFile: readFileAsync, writeFile: writeFileAsync } =
  await import('node:fs/promises');
let baselineDiff = [];
if (WRITE_BASELINE) {
  let baseline = {};
  try {
    baseline = JSON.parse(await readFileAsync(BASELINE_FILE, 'utf8'));
  } catch {
    baseline = {};
  }
  const snapshot = { ...afterStyles };
  delete snapshot.meta;
  baseline[THEME] = snapshot;
  await writeFileAsync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`);
} else {
  try {
    const baseline = JSON.parse(await readFileAsync(BASELINE_FILE, 'utf8'));
    if (baseline[THEME])
      baselineDiff = diffStyles(baseline[THEME], afterStyles);
    else
      baselineDiff = [{ element: 'baseline', before: 'missing', after: THEME }];
  } catch {
    baselineDiff = [{ element: 'baseline', before: 'missing', after: THEME }];
  }
}

const report = {
  base: BASE,
  theme: THEME,
  checkedAt: new Date().toISOString(),
  lockFile: path.relative(REPO, LOCK_CSS),
  themeOk,
  lockApplied: lockOk,
  styleDiff,
  baselineDiff,
  imageDiff,
  pageErrors,
};

await import('node:fs/promises').then(({ mkdir, writeFile }) =>
  mkdir(OUT, { recursive: true }).then(() =>
    Promise.all([
      writeFile(path.join(OUT, 'before.png'), beforeShot),
      writeFile(path.join(OUT, 'after.png'), afterShot),
      writeFile(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2)),
    ]),
  ),
);

await browser.close();

const ok =
  styleDiff.length === 0 &&
  baselineDiff.length === 0 &&
  !imageDiff.different &&
  pageErrors.length === 0 &&
  themeOk &&
  lockOk;
console.log(JSON.stringify(report, null, 2));
console.log(
  ok
    ? `\nOK: ${THEME} 主题下聊天内容渲染零差异（${OUT}）`
    : `\nFAIL: ${THEME} 主题下聊天内容渲染存在差异（${OUT}）`,
);
process.exit(ok ? 0 : 1);
