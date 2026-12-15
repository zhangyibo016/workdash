# Git 历史导览（期末考评）

本文是给评审看的入口：**起点与最终提交在哪、挑哪条功能线看、每一步为什么改**。
历史本身不靠提交数量堆出来，每条提交对应一个具体问题或一次需求修正。

## 1. 起点与最终提交

| 标记 | 提交 | 日期 | 含义 |
| --- | --- | --- | --- |
| `course-start` | `72449e59` | 2026-10-10 | 仓库根提交，项目起点 |
| `chat-stream-v1` | `b101247f` | 2026-10-27 | 样板功能初版：逐词流式显示 |
| `chat-stream-fix` | `01ee1535` | 2026-10-27 | 样板功能修正：选择器 bug |
| `chat-stream-final` | `f8740548` | 2026-10-27 | 样板功能定稿：按用户反馈回到逐词方案 |
| `course-final` | 见 `git rev-parse course-final` | 2026-12-13 | 期末最终提交（含模块拆分与 README） |

复核命令：

```sh
git log --graph --oneline --decorate --all
git show course-start --stat
git show course-final --stat
git log --oneline course-start..course-final
```

## 2. 样板功能：聊天流式渲染

选择它的原因：同一条功能线里同时出现了**初版 → 增强 → 回归修复 → 方案被用户否决 → 定稿**，
每一类修正在历史里都留了痕，而不是把最终代码一次性塞进一个 commit。

| 提交 | 日期 | 阶段 | 改了什么 / 为什么 |
| --- | --- | --- | --- |
| `cd505106` | 10-22 10:50 | 初版 | 用 `useSmoothText` 把流式到达的 token 平滑成恒速打字机（60 字/秒 + 缺口 8% 追赶），解决“一块一块蹦”的观感 |
| `346da116` | 10-22 10:59 | 增强 | 给流式 Markdown 块加整体淡入，避免新块突然出现 |
| `094e5d58` | 10-22 11:20 | 修正 | 切回会话时打字机从头重播，长回复会卡死主线程 → 重挂载时直接补齐到最新文本，不再重播 |
| `bfc66401` | 10-27 13:43 | 回归修复 | 主题重写把 shimmer / cursor / block-reveal 三条动画一起删掉了 → 逐条恢复 |
| `b101247f` | 10-27 17:32 | 改版 | 光标式逐字显示不够明显 → 改为 rehype 尾部 tokenizer 的逐词显示，去掉 stream cursor |
| `01ee1535` | 10-27 20:37 | 修正 | shimmer 完全不生效：`.chat-streaming` 与 `.markdown-prose` 是**同一个节点**，选择器却写成了后代 → 改成复合选择器 |
| `f8740548` | 10-27 21:52 | 需求修正 | 用户明确偏好逐词淡入 + 打字机，否决 shimmer 扫光 → 从 `b101247f` 恢复逐词方案并删掉多余逻辑 |

对应代码位置：

- `lib/hermes/streamReveal.js` — 逐词切分
- `components/hermes/MessageBubble.js` — 打字机 / 逐词 reveal
- `app/globals.css` — 流式动画 keyframes 与聊天皮肤变量

逐条查看：

```sh
git show cd505106
git show 01ee1535 -- app/globals.css
git show f8740548 -- components/hermes/MessageBubble.js
git log -p --follow -- components/hermes/MessageBubble.js
```

## 3. 期末前的收尾提交（2026-12-12 ~ 12-13）

| 提交 | 内容 |
| --- | --- |
| `112adad9` | 会议声纹分离、参会人锁定、会议分类（迁移 0014–0016） |
| `bf13c98e` | 页面过渡、自托管字体、原生 dialog |
| `f576ce3b` | 用户在场检测与 gbrain 分类回填 |
| `5cdbda7d` | Hermes 会话来源枚举与模型切换竞态 |
| `d323f2f9` | 参会人只写 frontmatter 规范边 |
| `0467daf8` / `d2a29220` | 页面细节与配置收尾 |
| `671a8fd0` | 共享前移除个人路径、内网地址与抓包签名 |
| `course-final` | README 模块清单与仓库整理 |

## 4. 其他可对照的功能线

| 功能 | 提交链 | 看点 |
| --- | --- | --- |
| 云谷课件采集 | `57c07eb9` → `a30a0c6e` → `cbbcb5e5` | 先做摘要，发现失真后改为保存原文 Markdown，再兼容任意 `<main>` 布局 |
| GBrain 记忆图谱 | `b88cf398` → `71baa6d7` → `1a33e14d` → `6ea8f302` → `f281b43d` → `6609f944` | 初版 tab → SQL → 中文化 → 完整视图 → 交互打磨 → 文档 |
| 会议录音上传 | `32998f17` | 流式录音不知道最终大小，complete 改为按实际分片推导，修复收尾失败 |
| 承诺追踪 | `d3555ba3` | 钉钉消息 + AI 听记抽软承诺，指纹去重后入账并联动看板任务 |

## 5. 提交信息约定

统一使用 `type(scope): 摘要`，正文写“为什么”而不是“改了哪些文件”：

- `feat` 新功能（初版）
- `fix` 修正 bug 或需求偏差
- `refactor` 不改变行为的结构调整
- `docs` 文档
- `chore` 构建、依赖、配置

评审时可以只看 `git log --oneline` 的摘要判断每条提交的意图，再用 `git show <hash>` 看细节。

## 6. 为什么没有刷提交

- 提交按功能聚合，一次提交对应一个可解释的改动，不拆成无意义的碎片。
- 不制造空提交、不改提交日期、不做连续打卡式提交。
- 需求反转（`f8740548`）如实保留，不用 rebase 抹平，历史能看出方案是怎么被否决的。