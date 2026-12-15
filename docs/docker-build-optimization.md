# Docker 构建优化（2026-10-14）

机器规格：6 核 / 7.4G 内存 / 根盘 58G（构建时已用 78%），同时常驻 12 个容器。
`docker compose build app` 之前一次要十几分钟、CPU 打满、磁盘越用越紧
（冷 store 的那几轮实际跑了 20 分钟以上：935 个包从零下载，公网只有 40–800KiB/s）。
下面是实测归因和已经落地的分层改法。结果在第六节：**1.94G → 921M，增量构建 127s**。

## 一、四个成本中心（都有数字）

| # | 现象 | 实测 | 根因 |
| --- | --- | --- | --- |
| 1 | 运行镜像 1.94G | `COPY --from=builder /app/node_modules ./node_modules` 单层 **1.14G** | 把 builder 的整棵树（含全部 devDependencies）复制进生产镜像 |
| 2 | 每次构建都全量重下依赖 | `resolved 935, reused 0, downloaded 930` → **400s+** | install 层没有 store 缓存挂载；根盘吃紧时 BuildKit GC 会直接淘汰旧缓存层 |
| 3 | 下载速度只有 36–845 KiB/s | pnpm 日志里的 `WARN Tarball download average speed` | 容器里没有 host 的 `/etc/npmrc`，构建走公共 registry 而不是内网镜像 |
| 4 | 改一行代码就全量重来 | `prisma generate`、`next build` 每次都重跑 | generate 排在 `COPY . .` 之后；`.next/cache` 没挂载，webpack 每次冷编译 |

镜像里那棵依赖树的构成（`docker history` + 容器内 `du`）：

```
1.1G  /app/node_modules        ← 运行镜像里最大的一层
 168M  next@16.2.6              124M  @next/swc-linux-x64-musl
  81M  @prisma/client            42M  @prisma/studio-core
  40M  prisma (CLI)              40M  lucide-react
  34M  pdfjs-dist                33M  effect
```

对照实验（同一份 lockfile，host 上跑，store 已预热）：

```
pnpm install --frozen-lockfile          1.1G，30.3s     ← 有 store 时 install 的真实成本
pnpm install --frozen-lockfile --prod   1.06G           ← 只去 dev 依赖，几乎没省
prisma CLI 单独装（deploy/prisma-cli）  122M（host du） ← 镜像里实测 253M，见下
```

> host 上 `du -sh node_modules` 会**少算**：pnpm 把包硬链接到 store，`du` 认为这些块
> 已经被数过了。同一棵 `/opt/prisma-cli` 在镜像里是 252.8M（层大小 265M）。
> 估体积只能看 `docker history` 或者容器里 `du`，别信 host 的 `du`。

`--prod` 省不了多少：`next` + `@next/swc` + prisma 本身就是运行期依赖，1.1G 里只有
约 40M 是真正的 dev 依赖。所以**只换 `--prod` 是无效优化**，必须换成
Next 文件追踪出来的那棵树（旧镜像的 `.next/standalone` 那层只有 81M）。

## 二、为什么不能无脑用追踪树：本仓库的特殊结构

`.next/standalone/node_modules` 只包含「Next 服务端运行时真正 require 到的文件」。
本仓库有六个服务**复用 app 镜像、热挂载自己的源码、以普通 node 进程运行**
（这些服务定义在本机的 `compose.override.yml` 里，挂载目标是 `/app/services/<名字>`，
`working_dir: /app`）：

```
dingtalk-bridge / dingtalk-backfill   require('pg')
mail-bridge                           require('pg') / imapflow / mailparser
ft-lab                                require('pg') / cheerio / jsdom / @mozilla/readability / turndown
cleanup/prune.mjs                     require('pg')
```

因为脚本就落在 `/app` 底下，`require('pg')` 会顺着 `/app/node_modules` 往上找到包 ——
所以这些包必须在**运行镜像**里，而不是在 builder 里。

它们不在 Next 的模块图里；webpack 打过的包，其 `node_modules` 目录会被追踪器裁掉。
旧镜像里它们能用，纯粹是那 1.14G 全量树顺手把一切都带上了。
直接换成追踪树 = 这几个采集容器启动就 `MODULE_NOT_FOUND`，然后 crash-loop。

> 对不跑这些服务的外部使用者：`cheerio / jsdom / @mozilla/readability / turndown`
> 是这一份 fork 为了让 ft-lab 热挂载能跑才留下的，属于可裁项 —— 删掉
> `deploy/collector-deps/package.json` 里这四个依赖、删 `Dockerfile` 的 `collector-deps`
> 层和它那句 `COPY`，再同步删 `scripts/check-runtime-requires.mjs` 的
> `REQUIRED_MODULES` 对应行即可（镜像少 47M）。
> `pg` 不是可裁项，Next 自己 `lib/db.js`、`app/api/control/settings/route.js` 就在用它。

三个配套动作解决这件事（三个都是实测出来的，不是设计上「应该可以」）：

1. **在模块图里的包** —— `next.config.mjs` 的 `serverExternalPackages` 补
   `pg / imapflow / mailparser / nodemailer / @prisma/adapter-pg / pdfjs-dist` 等。
   标成 external 之后 Next 不打它们，而是**整包复制进 standalone 产物**，
   追踪树里才有，采集器照旧能 require。
   两个实测细节：
   - 这个列表只决定「已经在模块图里的包」怎么打包。cheerio/jsdom 这类
     Next 侧一处 import 都没有的包，写进列表**不会**让它们出现在产物里。
   - Next 是按「被 import 到的那个 specifier」复制的：`import('pdfjs-dist/legacy/build/pdf.mjs')`
     这种子路径写法，产物里就只有 `pdfjs-dist/legacy/`，裸 `require('pdfjs-dist')`
     解析不到（没有 package.json）。所以自检脚本查的是真实 specifier，不是包名。
2. **不在模块图里的包** —— 新增 `deploy/collector-deps`（独立最小 workspace，
   `cheerio / jsdom / @mozilla/readability / turndown`），Dockerfile 单独一层把它的
   `node_modules` 复制到**镜像的 `/node_modules`**。Node 解析裸包名会从文件所在目录
   一路向上走到根目录，所以挂在 `/app/services/*` 下的采集器能 require 到，
   而 `/app/node_modules` 那棵追踪树保持干净（不会出现两份 pg 这种重复实例）。
3. **只要一个 CLI 的** —— `docker-entrypoint.sh` 需要的 `prisma` CLI 在 devDependencies 里，
   追踪树不会带。单独开一层 `migrate-tool` 放到 `/opt/prisma-cli`，用 PATH 暴露。
   实测这层 253M（`prisma` 的 `dependencies` 硬带了 studio-core / effect / pglite，
   没有 omit 的口子），但比起让整棵 1.14G 的树为它陪绑仍然是净赚。

`package.json` 和 `pnpm-lock.yaml` 都没有改动，锁文件里所有版本区间按 lockfile 原样解析。
把 `prisma` 挪进 `dependencies` 同样不需要动 lockfile，但它会连带重新解析整棵树
（`@aws-sdk/client-s3` 用的是 `latest` 区间），在一个只谈镜像分层的改动里塞一次依赖升级
是不划算的风险。`prisma generate` 在 `deps` 阶段能跑通，是因为那一层里 devDependencies
本来就在，不需要它出现在运行期。

顺带一个要留意的行为变化：`pg`、`@prisma/adapter-pg` 从「被 webpack 打进 bundle」变成
「运行期从 node_modules 加载」。这是 Next 官方对带原生绑定/动态 require 的服务端包的
推荐做法（`lib/db.js` 正是在函数里 `require('@prisma/adapter-pg')`），但属于运行期语义
的改动，上线后重点看 `/chat` 钉钉侧栏、`/mail`、`/fine-tune`。

### 还有一个坑：standalone 产物会把 webpack 缓存一起带上

把 `.next/cache` 挂成 BuildKit cache mount 之后，实测 `.next/standalone/.next/cache`
里有 **591M** 的 `cache/webpack` —— Next 16 生成 standalone 产物时连缓存目录一起复制进去。
第一轮构建这个坑看不见（挂载点还是空的，副本就是 0），第二次开始才炸出来：
镜像从 866M 变成 1.57G。所以 `builder` 层在 `pnpm run build` 后面跟了一句
`rm -rf .next/standalone/.next/cache`：删的是产物里的副本，挂载点在
`/app/.next/cache` 那一层路径，不受影响，下次构建照样增量。
这条只能实测发现，看 Dockerfile 是看不出来的。

## 三、落地后的分层与失效边界

```
base          node:22-alpine + corepack；固定 store=/pnpm/store；可选 NPM_REGISTRY；pnpm 重试参数
deps          package.json / pnpm-lock.yaml / pnpm-workspace.yaml / prisma/
              ├ RUN --mount=type=cache(id=wd-pnpm-store,sharing=locked)
              │     pnpm install --frozen-lockfile --prefer-offline
              └ RUN pnpm exec prisma generate                    ← 只跟 schema+锁文件绑定
builder       deps 的 node_modules + 源码
              └ RUN --mount=type=cache(id=wd-next-cache,target=/app/.next/cache)
                    pnpm run build && rm -rf .next/standalone/.next/cache
migrate-tool  FROM deps + deploy/prisma-cli 独立清单 → 镜像里 265M（只有 prisma CLI）
collector-deps FROM deps + deploy/collector-deps 独立清单 → 镜像里 47M（/node_modules）
runner        standalone 产物（82.8M，含追踪出来的 node_modules）+ 上面两层 + ffmpeg
verify        只在 --target verify 时构建：逐条解析每个容器入口的 import/require
```

| 改了什么 | 重跑什么 |
| --- | --- |
| 业务代码 / `app/**` / `lib/**` | `builder`（webpack 有增量缓存）+ `runner` |
| `prisma/schema.prisma` | `deps` 的 generate + `builder` + `runner` |
| `package.json` / `pnpm-lock.yaml` | 全部，但 store 命中后 install 从 400s 降到 30s 量级 |
| `deploy/prisma-cli/pnpm-lock.yaml` | 只有 `migrate-tool` + `runner` 的那个 COPY 层 |
| `deploy/collector-deps/pnpm-lock.yaml` | 只有 `collector-deps` + `runner` 的那个 COPY 层 |
| `next.config.mjs` | `builder` + `runner`（追踪结果变了） |
| 只改 `docs/`、`*.md`、`*.bak-*`、`data/` | **什么都不重跑**（已从构建上下文排除） |

`migrate-tool` / `collector-deps` 挂在 `deps` 下面是有意的：deps 刚把 935 个包灌进共享
store，这两层再装 135 / 62 个包基本全部本地命中，而且 DAG 保证它们排在 deps 之后 ——
几个 install 不再同时抢 `sharing=locked` 那把锁。
中间 stage 的基底不会被导出，runner 只 `COPY --from=migrate-tool` 那 265M、
`COPY --from=collector-deps` 那 47M。

两份 lockfile 要一起动：`deploy/prisma-cli/package.json` 精确锁 `prisma@7.10.0`，
根 `package.json` 的 `prisma` 是 `^7.8.0`（当前也解析到 7.10.0，所以今天没有漂移）。
但只有 `deploy/prisma-cli/pnpm-lock.yaml` 会长期固定 CLI 版本，
升级 Prisma 时很容易只改根锁文件，变成「client 7.x 生成、CLI 7.y 迁移」。
一起改：`pnpm --dir deploy/prisma-cli add prisma@<版本>`。
旧镜像碰不到这个坑，是因为那时候 `prisma` 和 `@prisma/client` 在同一棵树、同一把锁里。

两个 cache mount 都带 `sharing=locked`：两个构建同时在跑时，store 与 webpack 缓存
是串行复用同一份，不会各自重下一遍。

## 四、根盘与 BuildKit GC（不处理，上面三条全白做）

```
/dev/sda1        58G 已用 45G（78%）
Build Cache      13.11G，其中 11.14G reclaimable
镜像             16.18G，其中 9.57G reclaimable
```

根盘用到 ~80% 时 BuildKit 会**主动淘汰构建缓存**，下次构建只能全量重来 ——
这就是这次看到 `reused 0` 的直接原因。已执行的清理（只动悬空镜像和构建缓存，
不碰镜像 / 容器 / 卷）：

```bash
docker builder prune -f --keep-storage 6GB   # 回收 5.4G
docker image prune -f                        # 回收 5.4G
```

长期做法二选一：把 `/var/lib/docker` 迁到 `/data`（118G，几乎没用量），
或者固定构建缓存预算并定期 `./scripts/docker-build.sh --prune`。

## 五、用法

```bash
./scripts/docker-build.sh                   # flock 串行锁 + compose 构建 + 依赖自检 + 耗时/体积
./scripts/docker-build.sh --only-verify     # 不构建，只对当前 :latest 自检
./scripts/docker-build.sh --prune           # 构建后把缓存压回预算
docker buildx build --target verify -t wd-verify .   # CI 里当把关用
docker compose up -d --build app            # 老命令照旧可用
docker compose exec -T app node /opt/check-runtime-requires.mjs   # 在跑着的容器里查
```

`flock` 那把锁是必须的：2026-10-14 实测有两个 `docker compose build app` 同时在跑
（一个来自另一会话的 `up -d --build`），6 个核被两棵 webpack 分掉，只会一起变慢。

## 六、实测结果（2026-10-14，本机 6 核 / 7.4G）

| 口径 | 改前 | 改后 |
| --- | --- | --- |
| 镜像体积 | **1.94 GB** | **921 MB** |
| 运行期依赖层 | `COPY /app/node_modules` **1.14 GB** | standalone **82.8 MB** + collector-deps **47.3 MB** |
| 迁移工具 | （混在那 1.14 GB 里） | `/opt/prisma-cli` 265 MB（单独一层） |
| 容器内 `/app/node_modules` | 1.1 GB | 65.9 MB |
| 增量构建（改一行代码） | 每次都重下 935 包 + 冷编译，400s+ | **127s**（含 verify） |
| 构建期运行期依赖自检 | 无 | verify 15 个必需包全过 |

验收命令：

```bash
docker history personaldash-share-app:latest --format '{{.Size}}\t{{.CreatedBy}}' | head -12
# 期望：1.14G 的 node_modules 层消失，换成 82.8M 的 standalone + 47.3M 的 /node_modules
docker run --rm --entrypoint du personaldash-share-app:latest -sh /app/node_modules
./scripts/docker-build.sh   # 第二次跑：install 应当 reused≈935，总时长在 2 分钟量级
```

自检怎么算通过 —— 直接把热挂载的采集器源码挂进新容器，按文件所在目录解析裸包名
（和容器里真实的解析路径一致）：

```bash
# 4 个采集器入口的全部裸 require 都能解析
docker run --rm -w /app --entrypoint sh personaldash-share-app:latest \
  -v "$PWD/services/ft-lab:/app/services/ft-lab:ro" -c 'node -e "..."'
# 实测：ft-lab 5 个包 / dingtalk-bridge 3 个 / mail-bridge 4 个 / cleanup 1 个，全部 OK；
# cheerio 解析到 /node_modules/.pnpm/cheerio@1.2.0/... —— 走的就是根目录那棵树。
```

启动冒烟测试（不碰线上容器，另起一个 `node server.js`）：Next 16 起来并 `✓ Ready`，
`/_next/static/chunks/*.js` 返回 200，webpack runtime 和各 chunk 都能加载；
`instrumentation.js` 如期在 `lib/config.js` 处因为没给 `DATABASE_URL` 而报错 ——
这说明追踪树 + external 包这套组合在运行期是自洽的。

**还没有做的一步**：把线上的 `workdash` 和五个复用这个镜像的容器切到新镜像。
这需要重建容器（`docker compose up -d app ft-lab dingtalk-bridge dingtalk-backfill mail-bridge yungu-bridge`），
要等一次人批准的窗口。回滚标签：`personaldash-share-app:rollback-20261014`。

## 七、还能继续做的

1. **devDependencies 瘦身**：唯一查实的死依赖是 `@playwright/test`（没有任何用例 import 它；
   `scripts/mail-preview-shot.mjs` 用的是绝对路径直连 `playwright-core` + host 的
   `~/.cache/ms-playwright`，跟这个包无关）。
   `espree` 和 `fake-indexeddb` 我一开始怀疑是死的，**查了不是**：前者是
   `eslint.config.mjs` 的 parser，后者被 `pnpm test` 里六个 `lib/cache/*.test.js` import。
   而且它们只影响 `deps`/`builder`，不进运行镜像，收益基本为零。
   真要删得重新生成 lockfile，而 `@aws-sdk/client-s3` 用的是 `latest` 区间，
   重新解析会让一批传递依赖跳版本 —— 得连着跑一遍 `pnpm test` 才能合。
2. **换构建前端**：serwist（PWA）只支持 webpack，`pnpm build` 是
   `next build --webpack`；webpack 缓存靠 `.next/cache` 挂载复用。
   Turbopack 要等 PWA 迁到 Workbox 之后才能评估。

## 八、查过并且确认「不能砍」的

- **ffmpeg（镜像内 133M）**：Dockerfile 那句「retained for optional audio conversion
  helpers」是真的有调用方，不是历史包袱：
  `lib/meetingPipeline/storage.js:132` spawn ffmpeg 转 MP3，
  `lib/readLaterAudio.js` 用它把 WAV 片段合成 AAC。
  Alpine 没有提供裁剪版（只有全量 `ffmpeg`，附带 vulkan/shaderc/libplacebo 这些
  视频编解码依赖），要省这块得自己出静态二进制，风险大于收益。
- **`/opt/prisma-cli`（镜像内 253M）**：`prisma` CLI 的依赖是硬编码的
  （`@prisma/studio-core` 43M、`effect` 34M、`@electric-sql/pglite` 24M、
  `@prisma/dev` 19M、`@prisma/engines` 23M 全在 `dependencies` 里，
  `optionalDependencies` 是空的），pnpm 层面没有任何 omit 能把它们摘掉。
  想再瘦只能改部署形态：把「启动即迁移」换成一个一次性的 `compose run migrate` 服务
  （`target: migrate-tool`），运行镜像里就没有这 253M。
  这改动会动到每个使用者的启动流程，所以这次没做。
- **`pg`**：Next 自己就在用（`lib/db.js`、`app/api/control/settings/route.js`），
  不是为采集器才留的。

### 附：`@playwright/test` 与浏览器缓存

只装在 `deps`/`builder`，不进运行镜像。构建里没有 `playwright install`，
所以 `/root/.cache/ms-playwright` 不会出现在任何层里。
