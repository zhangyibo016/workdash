# syntax=docker/dockerfile:1
#
# WorkDash app image — 分层构建（2026-10-14 重构）
#
#   base        node:22-alpine + corepack/pnpm；固定 store 目录；可选内网 registry
#   deps        清单 + prisma/ -> 全量 node_modules -> prisma generate   （构建期）
#   builder     deps 的 node_modules + 源码 -> next build（webpack，serwist 不支持 Turbopack）
#   migrate-tool  只装 prisma CLI（~122M），给入口的 migrate deploy 用
#   runner      standalone 产物（含 Next 追踪出来的运行期依赖）+ /opt 里的迁移工具
#   verify      构建期自检：runner 里每个容器入口的 import/require 都要能解析
#
# 这一版在解决什么（6 核 / 7.4G 内存 / 根盘 58G 用到 78% 的机器）：
#   1. 旧 runner 把 builder 的整棵 node_modules（含全部 devDependencies）COPY 进运行镜像：
#      单层 1.14G，镜像 1.94G。tar + sha256 归档这一层要几十秒 CPU，改一行代码就重来。
#      现在运行期依赖只有 Next 文件追踪出来的那一棵（standalone/node_modules）。
#   2. install 没有缓存挂载 -> 每次 935 个包全量重下（容器内走公网 registry，36–845KiB/s，
#      400s+；有 store 时同一份锁文件 30s 装完）。现在 pnpm store / .next/cache 都是 cache mount。
#   3. prisma generate 排在 COPY . . 之后 -> 任何一行代码改动都重新生成 client。
#      现在它只跟 schema + 锁文件绑定。
#   4. 并行构建互相抢资源（2026-10-14 实测两个 bake 同时在跑，各自重下一遍依赖）。
#      cache mount 用 sharing=locked 串行化；入口脚本 ./scripts/docker-build.sh 还加了 flock。
#
# 数字与逐层归因：docs/docker-build-optimization.md
#
# 用法：
#   ./scripts/docker-build.sh                 # compose 构建 + 运行期依赖自检 + 体积/耗时
#   docker buildx build --target verify -t wd-verify . # 只跑自检（含依赖变更的构建用它把关）
#   docker compose up -d --build app          # 老命令照旧可用

# ---------------------------------------------------------------------------
# base
# ---------------------------------------------------------------------------
FROM node:22-alpine AS base

# 固定 store 路径：所有 stage 共用同一个 cache mount，否则换个 stage 就重下一遍。
ENV NEXT_TELEMETRY_DISABLED=1
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV npm_config_store_dir=/pnpm/store
# 镜像站偶发 ECONNRESET（2026-10-14 实测：deps 和 migrate-tool 两个 install 同时在跑时，
# 拉 @prisma/studio-core 这个 10M 的包被 reset，默认只重试 2 次就把整个构建打挂）。
# 加重试 + 拉长上限，配合下面的 --prefer-offline：命中 store 的包根本不走网络。
ENV npm_config_fetch_retries=4
ENV npm_config_fetch_retry_maxtimeout=120000
ENV npm_config_fetch_timeout=300000

# 可选内网镜像。留空 = 公共 registry（对外人默认能构建）。
# 本机设 NPM_REGISTRY=http://<verdaccio>/ 可以绕开 40–800KiB/s 的公网下载。
ARG NPM_REGISTRY=
RUN if [ -n "$NPM_REGISTRY" ]; then printf 'registry=%s\n' "${NPM_REGISTRY%/}/" > /root/.npmrc; fi

# ---------------------------------------------------------------------------
# deps — 构建期依赖 + Prisma Client
# ---------------------------------------------------------------------------
FROM base AS deps
# Check https://github.com/nodejs/docker-node/tree/b4117f9333da4138b03a546ec926ef50a31506c3#nodealpine to understand why libc6-compat might be needed.
RUN apk add --no-cache libc6-compat git openssh-client
WORKDIR /app

# 只有清单进这一层：业务代码改动不会让 1.1G 的 install 重跑。
# prisma-workspace.yaml 必须带上：onlyBuiltDependencies / ignoredBuiltDependencies
# 决定哪些包允许跑 install 脚本，缺它 pnpm 会拒绝构建 prisma engines。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# generate 只吃 schema：schema 变了才重新生成 client。
COPY prisma ./prisma

# --prefer-offline：tarball 先查共享 store（两个 stage 共用同一个 cache mount），
# 只有 store 里没有的才去 registry。冷 store 第一次仍然要走网络，之后基本全命中。
RUN --mount=type=cache,id=wd-pnpm-store,target=/pnpm/store,sharing=locked \
    corepack enable && \
    pnpm install --frozen-lockfile --prefer-offline

# 生成到 node_modules 里，builder 直接复用（--frozen 锁文件 + 同一 store 保证可复现）。
RUN corepack enable && pnpm exec prisma generate

# ---------------------------------------------------------------------------
# builder — 源码 -> next build
# ---------------------------------------------------------------------------
FROM base AS builder
WORKDIR /app

# The browser page reads its search engine at build time (NEXT_PUBLIC_* values
# are inlined into the client bundle by Next), so this has to be an ARG in the
# builder stage — a runtime environment variable would never reach the client.
ARG NEXT_PUBLIC_BROWSER_SEARCH_ENGINE
ARG NEXT_PUBLIC_HOST_HOME=/home/user
ARG NEXT_PUBLIC_HOST_BRAIN_DIR=brain
ARG NEXT_PUBLIC_HOST_EXCHANGE_DIR=exchange
ARG NEXT_PUBLIC_OPENCODE_URL
ENV NEXT_PUBLIC_BROWSER_SEARCH_ENGINE=$NEXT_PUBLIC_BROWSER_SEARCH_ENGINE \
    NEXT_PUBLIC_HOST_HOME=$NEXT_PUBLIC_HOST_HOME \
    NEXT_PUBLIC_HOST_BRAIN_DIR=$NEXT_PUBLIC_HOST_BRAIN_DIR \
    NEXT_PUBLIC_HOST_EXCHANGE_DIR=$NEXT_PUBLIC_HOST_EXCHANGE_DIR \
    NEXT_PUBLIC_OPENCODE_URL=$NEXT_PUBLIC_OPENCODE_URL

# 依赖树 + 生成的 Prisma Client 都来自缓存层，只有 lockfile/schema 变化才会重建
COPY --from=deps /app/node_modules ./node_modules
ARG CACHE_BUST=1
# 低内存构建：限制静态生成 worker 数与 Node 堆上限（compose 里透传）。
ARG NEXT_BUILD_CPUS
ARG BUILD_NODE_OPTIONS
ENV NEXT_BUILD_CPUS=$NEXT_BUILD_CPUS \
    NODE_OPTIONS=$BUILD_NODE_OPTIONS
COPY . .

# 下面这些只是「让 next build 过 schema 校验 / prerender」的占位值，运行期由
# compose 的 env_file 覆盖；不是密钥，也不要放密钥。
ENV PRISMA_CLIENT_ENGINE_TYPE="library" \
    DATABASE_URL="postgresql://user:password@localhost:5432/personaldash" \
    VAULT_PATH="/vault" \
    MEETING_S3_ENDPOINT="http://localhost:9000" \
    MEETING_S3_PUBLIC_BASE="http://localhost:9000" \
    MEETING_S3_ACCESS_KEY="build" \
    MEETING_S3_SECRET_KEY="build" \
    QWEN_FILETRANS_BASE_URL="https://dashscope.aliyuncs.com/api/v1"

# webpack 的文件缓存 + Next 的构建缓存跨构建复用，这是二次构建不冷编译的关键。
# 只挂 cache 子目录：standalone 产物仍在层里，后面的 COPY --from=builder 不受影响。
RUN --mount=type=cache,id=wd-next-cache,target=/app/.next/cache,sharing=locked \
    corepack enable && \
    pnpm run build

# ---------------------------------------------------------------------------
# migrate-tool — 只有 Prisma CLI
# ---------------------------------------------------------------------------
# 为什么单独一层：prisma 在 devDependencies 里，standalone 追踪不会带上它；
# 而 docker-entrypoint.sh 每次启动都要跑 `prisma migrate deploy`。
# 旧做法是让整棵 1.14G 的 node_modules 顺便把 CLI 带进镜像。
#
# 为什么 FROM deps 而不是 FROM base：deps 刚把 935 个包灌进共享 store，这里再装 135 个包
# 基本全部命中缓存（配 --prefer-offline 连 metadata 都不查），并且 DAG 上天然排在 deps
# 之后，两个 install 不再抢同一把 store 锁。中间 stage 的基底不会被导出 —— runner 只
# COPY --from=migrate-tool 那 122M，所以 deps 的 1.1G 不会跟着进镜像。
FROM deps AS migrate-tool
WORKDIR /opt/prisma-cli
COPY deploy/prisma-cli/package.json deploy/prisma-cli/pnpm-lock.yaml deploy/prisma-cli/pnpm-workspace.yaml ./
# 必须留 install 脚本：@prisma/engines 靠它把 schema-engine 下载进包里。
# 加 --ignore-scripts 的话，容器启动跑 migrate deploy 时会现取引擎（断网就起不来）。
# 允许哪些包跑脚本由 deploy/prisma-cli/pnpm-workspace.yaml 的 onlyBuiltDependencies 决定。
# --prefer-offline：tarball 先查共享 store（两个 stage 共用同一个 cache mount），
# 只有 store 里没有的才去 registry。冷 store 第一次仍然要走网络，之后基本全命中。
RUN --mount=type=cache,id=wd-pnpm-store,target=/pnpm/store,sharing=locked \
    corepack enable && \
    pnpm install --frozen-lockfile --prefer-offline

# ---------------------------------------------------------------------------
# runner — 运行镜像
# ---------------------------------------------------------------------------
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PRISMA_CLIENT_ENGINE_TYPE="library"

# ffmpeg retained for optional audio conversion helpers (chat voice is Qwen realtime PCM).
# poppler-utils is required by verify (`pdftoppm` / `pdfinfo`) and by the PDF
# scanning pipeline (lib/hermes/pdfPages.js) for scan-only files.
RUN apk add --no-cache ffmpeg poppler-utils gcompat
# dws (DingTalk Workspace CLI) is a static Go PIE binary declaring the glibc
# interpreter; musl's loader serves it fine since it has no lib dependencies.
RUN mkdir -p /lib64 && ln -sf /lib/ld-musl-x86_64.so.1 /lib64/ld-linux-x86_64.so.2

# Add standard user/group
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Copy standalone output
# .next/standalone 自带 node_modules：那是 Next 文件追踪算出来的「服务端真正 require 到的
# 那些文件」，比整棵树小一个数量级。热挂载的采集器需要的包（pg/imapflow/mailparser/
# cheerio/jsdom/turndown/@mozilla/readability）由 next.config.mjs 的
# serverExternalPackages 保证整包进追踪结果 —— 漏了会在 verify 阶段直接构建失败。
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
# pdf.worker.mjs 是 pdf.mjs 运行时动态 import 的，文件追踪不会自动带它进 standalone；
# verify 脚本从 /app/server.js 解析模块，所以这里同时补到 /app/node_modules。
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs /app/.next/standalone/node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs /app/node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/prisma ./prisma
COPY --from=builder --chown=nextjs:nodejs /app/prisma.config.ts ./prisma.config.ts

# 迁移工具放在 /opt，不并进 /app/node_modules：两棵 pnpm/真实目录混在一棵树里
# 会出现「同名一处是符号链接、另一处是真实目录」的覆盖冲突。
COPY --from=migrate-tool --chown=nextjs:nodejs /opt/prisma-cli/node_modules /opt/prisma-cli/node_modules
ENV PATH="/opt/prisma-cli/node_modules/.bin:${PATH}"

# 之前是 USER root + chmod +x + USER nextjs 三条指令（多两层），--chmod 一条搞定
COPY --chmod=755 docker-entrypoint.sh /docker-entrypoint.sh

USER nextjs

EXPOSE 3001

ENV PORT=3001
ENV HOSTNAME="0.0.0.0"

CMD ["/docker-entrypoint.sh"]

# ---------------------------------------------------------------------------
# verify — 运行期依赖自检（`--target verify`；不会进上面那层）
# ---------------------------------------------------------------------------
FROM runner AS verify
COPY --chmod=644 scripts/check-runtime-requires.mjs /tmp/check-runtime-requires.mjs
USER root
RUN node /tmp/check-runtime-requires.mjs
