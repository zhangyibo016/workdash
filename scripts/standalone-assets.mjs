import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const standalone = path.join(root, '.next', 'standalone');

if (!fs.existsSync(standalone)) {
  console.log('[standalone-assets] .next/standalone 不存在，跳过');
  process.exit(0);
}

const pairs = [
  ['.next', 'static', path.join('.next', 'static')],
  ['.next', 'public', 'public'],
];

for (const [label, name, relSrc] of pairs) {
  const src = path.join(root, relSrc);
  const dest = path.join(standalone, name === 'static' ? '.next/static' : 'public');
  if (!fs.existsSync(src)) {
    console.log(`[standalone-assets] 源缺失，跳过 ${label}: ${src}`);
    continue;
  }
  fs.cpSync(src, dest, { recursive: true, force: true, dereference: true });
  console.log(`[standalone-assets] ${src} -> ${dest}`);
}