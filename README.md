# WorkDash

自托管的个人工作台：以**一个 Markdown 笔记文件夹（vault）为唯一事实来源**，
把聊天、日程、任务、会议、邮件、课程和文件收进同一个界面。
Markdown 是源，Postgres 只是可重建的派生索引；网页里的编辑会写回笔记 frontmatter。

> 这是一个可裁剪的系统：核心只需 Postgres + 一个 vault 就能跑。
> 每个外部集成都独立开关，没配凭据时对应功能按钮会提示未配置，**不会影响其他模块**。

---

## 1. 模块总览

按“你想用哪个模块 → 需要补什么”排列。没列出的模块不依赖任何外部账号。

| 模块 | 入口 | 代码位置 | 需要你提供 | 不配会怎样 |
| --- | --- | --- | --- | --- |
| **核心工作台** | `/` | `app/page.js`、`lib/dashboard/` | `DATABASE_URL`、`VAULT_PATH` | 首页建议栏退回规则版面，仍可用 |
| **聊天（Hermes）** | `/chat` | `components/hermes/`、`lib/hermes/`、`app/api/hermes/` | `HERMES_DASHBOARD_URL`、`HERMES_DASHBOARD_SESSION_TOKEN` | 聊天页显示未连接 |
| **钉钉消息** | `/chat` 的钉钉 tab | `services/dingtalk-bridge/`、`lib/dingtalk/` | 宿主安装并登录 `dws`，配置 `DWS_*` 路径 | 只能看本地数据，不能收发 |
| **日历** | `/calendar` | `lib/caldav/`、`app/api/calendar/` | 可选；`CALDAV_*` | 只显示 vault 里的日期笔记 |
| **看板 / 项目** | `/kanban`、`/projects` | `components/kanban/`、`lib/dashboard` 索引 | 无 | — |
| **会议** | `/meetings` | `lib/meetingPipeline/`、`services/local-asr/` | S3（`MEETING_S3_*`）、转写（`QWEN_FILETRANS_*`）、会议 LLM（`MEETING_LLM_*`） | 可建会议笔记，不能跑音频管线 |
| **纪要中心** | `/transcript-center` | `components/transcript-center/` | 同会议 | 无数据时为空 |
| **课堂录音共享** | `/meetings` 内 | `lib/recordingShare*.js` | `RECORDING_SHARE_BASE_URL`、`RECORDING_SHARE_TOKEN` | 不能导入/排期 |
| **声纹与说话人** | `/voiceprint` | `services/local-asr/`、`lib/meetings/voiceprint*` | `MEETING_VOICEPRINT_ENABLED=1` | 只做普通转写 |
| **邮件** | `/mail` | `services/mail-bridge/`、`lib/mail/` | `MAIL_*`（IMAP/SMTP） | 页面为空，不能收发 |
| **文件** | `/files` | `app/api/exchange/`、`lib/files/` | `EXCHANGE_PATH`；可选 `GBRAIN_DATABASE_URL` | 本地上传/浏览可用，无语义检索 |
| **云谷课程** | `/yungu` | `lib/yungu/`、`services/yungu-bridge/`、`services/yungu-autosubmit/` | 云谷登录态/凭据 | 页面显示未配置 |
| **英语学习中心** | `/english` | `services/english-center/` | 边车启动；可选 OCR 地址 | iframe 打不开 |
| **模型控制台** | `/control` | `lib/control/`、`app/api/control/` | 运行时 provider（设置页填写） | 只显示目录，不能调用 |
| **微调训练场** | `/fine-tune` | `services/ft-lab/` | 本机训练环境 + `MEETING_LLM_*` | 页面可用，任务不能跑 |
| **B 站 / ChatGPT / 微信** | `/bili`、`/chatgpt`、`/wechat-frame` | `services/*-browser/`、`lib/bili/` | 各自 browser 服务 | iframe 空白 |
| **Magpie 网关** | `/magpie` | `lib/magpie.js` | 设置页填写 `magpie.baseUrl` / `adminKey`（只走服务端） | 显示未配置 |
| **推送** | 设置页 | `lib/push.js`、`sw/` | `VAPID_*` | 不推送，站内仍可见 |
| **终端** | `/terminal` | `services/terminal-gateway/` | `TERMINAL_*` + SSH 私钥 | 不启动边车 |
| **GitLab 镜像** | `/gitlab` | `lib/gitlab/` | `GITLAB_*` | 只读面板不可用 |
| **OpenCode** | `/opencode-frame` | 构建期 `NEXT_PUBLIC_OPENCODE_URL` | 远程 OpenCode 地址 | 不显示入口 |

**最小可运行集合**：`DATABASE_URL` + `VAULT_PATH`。其余全部可选。

---

## 2. 快速开始（Docker）

```sh
cp .env.example .env
# 至少改 DATABASE_URL；把 VAULT_HOST_PATH 指向你的 Markdown 文件夹
docker compose up -d --build
```

打开 `http://127.0.0.1:3003`。容器启动时自动执行 `prisma migrate deploy`。

没有 vault 也能启动：默认挂载空的 `./data/vault`，可以先点界面。
所有会碰个人账号的能力（钉钉、Hermes、邮件、云谷、gbrain、GitLab 镜像）
在没配凭据时保持关闭，所以裸克隆是一个**能跑但为空**的工作台，不包含原实例的数据。

Compose 默认启动：

- `app` — Next.js 应用（3003）
- `db` — Postgres 16（可换成你自己的）
- `pipecat-voice` — 聊天语音边车
- `libreoffice-converter` — 文档转文本
- `terminal-gateway` — 仅在 `COMPOSE_PROFILES=terminal` 时启动

---

## 3. 配置分层

`.env.example` 按模块分节，只需要填你要用的那一节。

### 必填

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | Postgres 连接串；默认对应 compose 里的 `db` |
| `VAULT_PATH` | 容器内 vault 根路径（compose 默认 `/vault`） |
| `VAULT_HOST_PATH` | 宿主机 vault 路径（bind mount 用） |

### 常用可选

| 变量 | 模块 |
| --- | --- |
| `HERMES_DASHBOARD_URL` / `HERMES_DASHBOARD_SESSION_TOKEN` | 聊天 |
| `DWS_PATH` / `DWS_CONFIG_HOST_PATH` / `DWS_DATA_HOST_PATH` | 钉钉 |
| `CALDAV_*` | 日历 |
| `MEETING_S3_*` / `QWEN_*` / `MEETING_LLM_*` | 会议音频管线 |
| `MAIL_*` | 邮件 |
| `GBRAIN_DATABASE_URL` | 文件语义检索（只读） |
| `VAPID_*` | Web Push |
| `TERMINAL_*` | 浏览器终端 |

完整清单和注释见 [`.env.example`](.env.example)。

---

## 4. 各模块接入要点

### 聊天（Hermes）

把 `HERMES_DASHBOARD_URL` 指到 Hermes 网关，`HERMES_DASHBOARD_SESSION_TOKEN`
填共享密钥。聊天走 WebSocket JSON-RPC：
`session.create` 的 `source` 只接受 `cli/tui/gui/acp/tool/oneshot`，
本应用固定用 `gui`。若同源反代 Hermes SPA，设置 `HERMES_BASE_PATH`（默认 `/hermes`）。

### 钉钉

在**宿主机**安装并登录 [`dws`](https://github.com/DingTalk-Real-AI/dingtalk-workspace-tool)：

```sh
dws auth login
```

再把 `DWS_HOST_PATH`、`DWS_CONFIG_HOST_PATH`、`DWS_DATA_HOST_PATH` 指到宿主目录。
消息同步是可选的，用 systemd 跑采集器：

```sh
cp deploy/systemd/dingtalk-bridge.service.example ~/.config/systemd/user/dingtalk-bridge.service
systemctl --user daemon-reload && systemctl --user enable --now dingtalk-bridge
```

### 会议音频管线

需要三样东西：S3 兼容存储、转写服务、一个 OpenAI 兼容的会议 LLM。
`MEETING_FORMATTER=opencode` 可改用 opencode 格式化代理，
把 [`lib/meetingPipeline/opencode/agents/`](lib/meetingPipeline/opencode/) 放到 opencode 宿主机。

录音上传支持流式未知大小：complete 阶段按实际分片推导最终大小。

### 文件与 gbrain

上传/下载只需 `EXCHANGE_PATH`。语义检索需要只读的 `GBRAIN_DATABASE_URL`；
没配时自动回退到本地全文搜索——同一套 UI，不报错。

### 终端

浏览器只拿到短期签名租约，`terminal-gateway` 校验后再开 SSH。私钥只挂给网关，
不要挂给 app。步骤见 `.env.example` 的 Terminal 一节；上线前必须校验并 pin 主机指纹。

---

## 5. 目录结构

```text
app/                 Next.js 页面与 API 路由
components/          React UI（shell、chat、meetings、files、layout、ui）
lib/                 领域逻辑：indexer、sync、caldav、hermes、会议管线、dashboard、mcp
services/            独立边车（每个目录自成一个服务）
  dingtalk-bridge/       钉钉消息采集/回填
  dingtalk-monitor/      钉钉监控与承诺追踪
  dingtalk-minutes/      AI 听记导入
  local-asr/             本地转写 + 声纹
  pipecat-voice/         聊天语音
  english-center/        英语学习中心
  ft-lab/                微调训练场
  yungu-bridge/          云谷页面/课件采集
  yungu-autosubmit/      云谷作业自动提交
  mail-bridge/           邮件采集
  terminal-gateway/      SSH 终端网关
  chatgpt-browser/       受控浏览器（ChatGPT）
  wechat-browser/        受控浏览器（微信）
  libreoffice-converter/ 文档转文本
prisma/              schema + 迁移（含手写钉钉表）
docs/                设计文档与页面地图
scripts/             一次性运维/采集/截图脚本
```

模块之间只通过三种方式耦合：

1. **vault 笔记**（Markdown/frontmatter）— 最稳定的事实层
2. **Postgres 派生索引** — 可重建
3. **HTTP / 子进程** — 边车与宿主工具

所以可以只启动你要的模块，其他目录不配也不会报错。

---

## 6. 开发与测试

```sh
pnpm install
pnpm dev          # http://localhost:3000
pnpm test         # node:test，覆盖 lib/ 与管线
pnpm lint
```

要求 Node 22+、pnpm 10。至少设置 `DATABASE_URL`、`VAULT_PATH`。

---

## 7. Git 历史与期末评审

- 起点与最终提交用 annotated tag 标出：`course-start`、`course-final`
- 样板功能线（聊天流式渲染）另有 `chat-stream-v1` / `chat-stream-fix` / `chat-stream-final`
- 逐条说明见 [`docs/git-history.md`](docs/git-history.md)

```sh
git log --graph --oneline --decorate
```

---

## 8. 安全边界

- **没有内置登录**。必须放在带 TLS 的反向代理后面，或自己在代理层加认证。
- `.env`、`compose.override.yml`、`data/`、私钥目录都不进版本库；仓库里没有任何密钥或令牌。
- Magpie 管理 key、钉钉/邮件/云谷凭据只在服务端读取，不下发浏览器。
- 终端私钥只挂给 `terminal-gateway`，且必须校验主机指纹。
- 共享/提交前请再确认一遍 `.env` 没有被误加入。
