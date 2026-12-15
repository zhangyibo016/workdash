/**
 * 把当前 globals.css 里 Google Fonts 的两条 @import 自托管到 public/fonts。
 *
 * 目的：去掉渲染阻塞的第三方 @import，同时保持字体文件、family 名、
 * 权重、unicode-range 与线上完全一致 —— 聊天内容的文字渲染不能变。
 *
 * 用法：node scripts/ui/fetch-fonts.mjs
 */

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');
const OUT_DIR = path.join(REPO, 'public/fonts');
const CSS_OUT = path.join(REPO, 'app/fonts.css');

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SOURCES = [
  'https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Geist:wght@300;400;500;600&family=Geist+Mono:wght@400;500&display=swap',
  'https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap',
];

const FACE_RE = /\/\*\s*([^*]+?)\s*\*\/\s*@font-face\s*\{([\s\S]*?)\}/g;
const URL_RE = /url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/;
const RANGE_RE = /unicode-range:\s*([^;]+);/;
const FAMILY_RE = /font-family:\s*'([^']+)'/;
const STYLE_RE = /font-style:\s*([^;]+);/;
const WEIGHT_RE = /font-weight:\s*([^;]+);/;
const DISPLAY_RE = /font-display:\s*([^;]+);/;

await mkdir(OUT_DIR, { recursive: true });

const faces = [];
const downloaded = new Map();

for (const source of SOURCES) {
  const response = await fetch(source, { headers: { 'user-agent': UA } });
  if (!response.ok) throw new Error(`${response.status} ${source}`);
  const css = await response.text();

  for (const match of css.matchAll(FACE_RE)) {
    const [, subset, body] = match;
    const url = URL_RE.exec(body)?.[1];
    const family = FAMILY_RE.exec(body)?.[1];
    if (!url || !family) continue;

    let file = downloaded.get(url);
    if (!file) {
      const fontResponse = await fetch(url, { headers: { 'user-agent': UA } });
      if (!fontResponse.ok) throw new Error(`${fontResponse.status} ${url}`);
      const bytes = Buffer.from(await fontResponse.arrayBuffer());
      const hash = createHash('sha256')
        .update(bytes)
        .digest('hex')
        .slice(0, 12);
      const slug = family.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      file = `${slug}-${hash}.woff2`;
      await writeFile(path.join(OUT_DIR, file), bytes);
      downloaded.set(url, file);
      console.log(`downloaded ${file} (${bytes.length} bytes)`);
    }

    faces.push({
      subset: subset.trim(),
      family,
      style: STYLE_RE.exec(body)?.[1]?.trim() || 'normal',
      weight: WEIGHT_RE.exec(body)?.[1]?.trim() || '400',
      display: DISPLAY_RE.exec(body)?.[1]?.trim() || 'swap',
      range: RANGE_RE.exec(body)?.[1]?.trim(),
      file,
    });
  }
}

const blocks = faces.map(
  ({ subset, family, style, weight, display, range, file }) => `/* ${subset} */
@font-face {
  font-family: '${family}';
  font-style: ${style};
  font-weight: ${weight};
  font-display: ${display};
  src: url('/fonts/${file}') format('woff2');${range ? `\n  unicode-range: ${range};` : ''}
}`,
);

const header = `/* 由 scripts/ui/fetch-fonts.mjs 生成，请勿手改。
 *
 * 字体来自 Google Fonts，按原 unicode-range 自托管到 /fonts。
 * 与 globals.css 原先的两条 @import 等价，但不阻塞首屏、不发第三方请求。
 * 聊天内容的字体栈在 app/chat-content-lock.css 中锁定，仍指向同一组
 * family 名（Geist / Geist Mono / Instrument Serif），因此渲染不变。
 */

`;

await writeFile(CSS_OUT, header + blocks.join('\n\n') + '\n');
console.log(
  `\n${faces.length} @font-face, ${downloaded.size} files -> ${CSS_OUT}`,
);
