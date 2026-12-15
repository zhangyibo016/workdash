#!/usr/bin/env node
// 运行期依赖自检（生产镜像瘦身后的正确性闸门）。
//
// 背景：runner 镜像不再复制整棵 1.1G 的 node_modules，只带 Next 文件追踪出来的
// `.next/standalone/node_modules`。追踪结果只覆盖 Next 服务自己的模块图，而本仓库
// 有一批以普通 node 进程运行、由 compose 热挂载源码的服务（dingtalk-bridge /
// mail-bridge / ft-lab / cleanup / yungu-bridge）：
//
//   它们的源码在镜像里根本不存在（实测只有 services/yungu-bridge 被追踪进去），
//   运行时靠 bind mount 挂进来；以前 require 能解析成功，纯粹是因为镜像里有全量树。
//
// 所以这里分两层检查：
//   A) REQUIRED_MODULES：这些进程需要的包，必须在 /app/node_modules 里解析得到。
//      这是硬保证 —— 漏一个就是 500 / crash-loop，而且只在那条业务路径上炸。
//   B) ENTRIES：镜像里真实存在的入口，逐条解析它们的 import/require（相对路径也查）。
//
// 用法：
//   ./scripts/docker-build.sh                     # 构建完自动跑
//   docker buildx build --target verify .         # 构建期当闸门（CI）
//   docker compose exec -T app node /opt/check-runtime-requires.mjs    # 线上随时自查
//
// 退出码：0 = 通过；1 = 有缺失（stderr 给出修法）。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const APP = process.env.APP_DIR || '/app';

// A) 热挂载 / 普通 node 进程运行期需要、但不在 Next 模块图里的包。
//    来源：grep services/**/*.{js,mjs} 的裸 import/require。
//    两条来路，解析结果都从 /app 出发向上走，所以本脚本一次查完：
//      /app/node_modules   由 Next 追踪 + next.config.mjs 的 serverExternalPackages 保证
//                          （pg 被四个采集器共用；imapflow/mailparser/nodemailer 是 mail-bridge）
//      /node_modules       由 Dockerfile 的 collector-deps 层保证
//                          （cheerio/jsdom/@mozilla/readability/turndown = ft-lab 的正文抽取）
const REQUIRED_MODULES = [
  'pg',
  'imapflow',
  'mailparser',
  'nodemailer',
  // Next 自己的服务运行时依赖（standalone 应该带；带着它们做回归基线）
  'next',
  '@prisma/client',
  '@prisma/adapter-pg',
  'undici',
  // 注意这里写的是「代码里真实 import 的那个 specifier」，不是包名。
  // Next 对 external 包是按被 import 到的文件复制的：pdfjs-dist 只有
  // lib/hermes/extractContent.js 里 `import('pdfjs-dist/legacy/build/pdf.mjs')` 这一处，
  // 所以产物里只有 legacy/ 目录，裸写 'pdfjs-dist' 反而解析不到（没有 package.json 入口）。
  'pdfjs-dist/legacy/build/pdf.mjs',
  // 这一条是 2026-10-14 线上「所有 PDF 附件都读不到」的根因守卫：worker 不在任何
  // 模块图里，是 pdf.mjs **运行时**才动态 import 的，所以文件追踪不会把它带进
  // standalone（构建期没人碰它）。必须由 next.config.mjs 的
  // outputFileTracingIncludes 显式补，而一旦哪天那三行配置被删掉，这里就会红，
  // 而不是等学生的作业面板显示「读不到：xxx.pdf」才发现。
  'pdfjs-dist/legacy/build/pdf.worker.mjs',
  'chokidar',
  'gray-matter',
];

// docker-entrypoint.sh 的 migrate deploy 用（Dockerfile 的 migrate-tool 层提供，挂在 PATH 上）。
// 运行期要被 spawn 的外部程序。
//
// poppler 那两个是 2026-10-14 加的：扫描件（没有文字层的 PDF）唯一的读法是把页面
// 渲染成 PNG 走图像通道（lib/hermes/pdfPages.js）。少了它们功能会**静悄悄退化**
// —— readAttachment 拿不到图就退回原来那句「读不到」，线上完全看不出来，所以必须
// 在这里红，而不是等学生发现。
const BINARIES = [
  { bin: 'prisma', why: 'migrate deploy 需要' },
  {
    bin: 'pdftoppm',
    why: 'pdfPages.js 渲染扫描件页面需要（apk 包 poppler-utils）',
  },
  { bin: 'pdfinfo', why: '同上，取 PDF 页数（apk 包 poppler-utils）' },
];

// B) 与 compose 里 `command: node services/...` 一一对应 + Next 自己的 server.js。
//    镜像里没有的会被标成 skip（它们由 host 热挂载提供），但 A) 已经覆盖了对应的包。
const ENTRIES = [
  'server.js',
  'services/dingtalk-bridge/collector.js',
  'services/dingtalk-bridge/backfill.js',
  'services/dingtalk-bridge/enrich.js',
  'services/mail-bridge/collector.js',
  'services/yungu-bridge/collector.mjs',
  'services/ft-lab/agent.js',
  'services/cleanup/prune.mjs',
];

// 入口之外必须存在的运行期资产（migrate deploy、页面静态资源、Prisma schema 都依赖这些）。
const REQUIRED_PATHS = [
  'server.js',
  'package.json',
  'prisma/schema.prisma',
  'prisma.config.ts',
  '.next',
  '.next/static',
  'public',
];

const SPEC_RE =
  /(?:\brequire\s*\(|\bfrom\s*|\bimport\s*\()\s*['"]([^'"]+)['"]/g;
const RELATIVE_CANDIDATES = (t) => [
  t,
  `${t}.js`,
  `${t}.mjs`,
  `${t}.cjs`,
  `${t}.json`,
  path.join(t, 'index.js'),
  path.join(t, 'index.mjs'),
];

const missing = [];
const fromApp = createRequire(path.join(APP, 'server.js'));

for (const rel of REQUIRED_PATHS) {
  if (!fs.existsSync(path.join(APP, rel)))
    missing.push(`[asset] ${rel} 不在镜像里`);
}

for (const mod of REQUIRED_MODULES) {
  try {
    fromApp.resolve(mod);
  } catch (err) {
    missing.push(
      `[module] ${mod} 在 ${APP}/node_modules 里解析不到（${err.code || err.message}）`,
    );
  }
}

for (const { bin, why } of BINARIES) {
  const onPath = (process.env.PATH || '')
    .split(path.delimiter)
    .some((dir) => fs.existsSync(path.join(dir, bin)));
  if (!onPath) missing.push(`[bin] PATH 里找不到 ${bin}（${why}）`);
}

let entriesSeen = 0;
let refsChecked = 0;
for (const entry of ENTRIES) {
  const file = path.join(APP, entry);
  if (!fs.existsSync(file)) {
    console.log(`skip（镜像内无该入口，运行期由 host 热挂载）: ${entry}`);
    continue;
  }
  entriesSeen += 1;
  const req = createRequire(file);
  const src = fs.readFileSync(file, 'utf8');
  let match;
  SPEC_RE.lastIndex = 0;
  while ((match = SPEC_RE.exec(src))) {
    const spec = match[1];
    if (spec.startsWith('node:')) continue;
    refsChecked += 1;
    if (spec.startsWith('.')) {
      const target = path.resolve(path.dirname(file), spec);
      if (!RELATIVE_CANDIDATES(target).some((c) => fs.existsSync(c))) {
        missing.push(`${entry} -> ${spec}（相对路径不在镜像里）`);
      }
      continue;
    }
    try {
      req.resolve(spec);
    } catch (err) {
      missing.push(`${entry} -> ${spec}（${err.code || err.message}）`);
    }
  }
}

if (missing.length) {
  console.error(
    `\n[verify] ${missing.length} 项缺失` +
      `（必需包 ${REQUIRED_MODULES.length}、PATH 工具 ${BINARIES.length}、` +
      `镜像内入口 ${entriesSeen}/${ENTRIES.length}、引用 ${refsChecked}）`,
  );
  for (const item of missing) console.error('  - ' + item);
  console.error(`
修法（按包在哪条路上被用到，三选一）：
  1. Next 服务端模块图里确实 import 了它，但被 webpack 打进 chunk 了（node_modules 被裁）
     -> 加进 next.config.mjs 的 serverExternalPackages，Next 会把整包复制进
        .next/standalone/node_modules，普通 node 进程才还能 require 到它。
  2. Next 侧一处 import 都没有，只有热挂载的采集器 / 独立 node 进程用它
     -> 加进 deploy/collector-deps/package.json 的 dependencies，然后
        pnpm --dir deploy/collector-deps install --lockfile-only
        （Dockerfile 的 collector-deps 层会把那棵树放进镜像的 /node_modules）。
  3. 包只在 devDependencies 里，而且运行期真的要一个 CLI
     -> 像 prisma 那样单独给一层（见 Dockerfile 的 migrate-tool）。
  4. 包确实没被用到了（入口已重构掉）-> 把它从本脚本的 REQUIRED_MODULES 里删掉，
     并在 commit message 里说明，别静默留着。
  5. 改完重跑：./scripts/docker-build.sh`);
  process.exit(1);
}

console.log(
  `[verify] ok：必需包 ${REQUIRED_MODULES.length} 个全部可解析、prisma CLI 在 PATH 上、` +
    `镜像内 ${entriesSeen} 个入口的 ${refsChecked} 个引用都能解析`,
);
