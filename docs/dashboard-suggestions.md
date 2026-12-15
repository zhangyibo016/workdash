# 工作台「建议」面板（AI 编排，非固定栏目）

首页右栏原来的静态「快捷入口」改成由 AI 编排的一屏建议。版面里放什么、放几条、
按什么顺序，都由当次的情况决定；没有模型时用同一套版式的规则版本。

## 分层

```
facts.js       只读聚合（云谷 / 待办 / 日历 / 钉钉 / 邮件 / 承诺 / 预算 / 监控 / GitLab）
   ↓
candidates.js  确定性候选池：每条候选自带事实、价值分、链接（纯函数，可单测）
   ↓
llm.js         模型只做「挑哪几条 + 排序 + 一句话」；引用候选 id，不生成数字
   ↓
board.js       缓存 / 调用预算 / 降级 / 反馈
   ↓
SuggestionsPanel.js  通用块渲染（focus / list / note / metrics / digest）
```

关键约束：模型不能编数字、时间、链接 —— 这些一律来自候选对象，
模型只输出 `{type, span, candidates:[id], say, cta}`。`metrics` 与 `digest`
由服务端确定性拼接。

## 省模型调用（硬指标）

| 机制 | 说明 |
|---|---|
| 缓存 | 版面缓存 5 分钟（`CACHE_TTL_MS`），命中时不采集事实、不调模型 |
| 指纹 | 候选 id + 分数档位（每 10 分一档）做 sha1；同一批事不重排 |
| 事件触发 | 只有「新出现且价值 ≥ 55」的候选才允许调模型 |
| 最小间隔 | 10 分钟一次 |
| 每日上限 | 默认 8 次（`DASHBOARD_MAX_CALLS_PER_DAY`） |
| 静默时段 | 23:00–07:00 不自动调用（手动刷新可穿透） |
| 单次整屏 | 一次请求产出所有块，不按栏目逐次调用 |
| 不推理 | 透传 `reasoning_effort: none`（推理模型否则会把 max_tokens 吃光、content 为空） |
| 早报独立 | 每天定时一次（默认 07:30），首页只读缓存，打开几次都不额外调用 |

## 早报

- 调度：`lib/dashboard/worker.js`，由 `instrumentation.js` 启动，每 5 分钟检查一次。
- 生成：`DASHBOARD_DIGEST_TIME`（默认 `07:30`）之后、当天还没有早报时生成；失败最多重试 3 次，间隔 20 分钟。
- 落盘：`.workdash/dashboard/digests/YYYY-MM-DD.json`（首页读）与同名 `.md`（留档）。
- 首页：折叠在建议面板底部；早报生成后，下一次读取会把 digest 块补进已有版面（不重新调模型）。
- 超过 12:00 不再补生成，避免晚上突然出现「早报」。

## 反馈

`POST /api/dashboard/feedback`：

```json
{ "candidateIds": ["yungu:123"], "verdict": "ignore" | "useful" | "reset", "blockId": "b-focus" }
```

- `ignore`：24 小时内不再出现该候选；
- `useful`：后续版面加分（+8，7 天）；
- 反馈只影响候选规则，不改模型权重，也不需要数据库迁移。

## 存储

全部在 vault 的点目录 `.workdash/dashboard/`（索引器与 gbrain sync 会跳过）：

- `board.json` 当前版面 + 候选（缓存）
- `state.json` 每日调用预算、已见候选、反馈、早报尝试记录
- `digests/YYYY-MM-DD.{json,md}`

## 配置（env）

| 变量 | 默认 | 说明 |
|---|---|---|
| `DASHBOARD_MODEL_VARIABLE` | 空 → 控制台里的 School（学校代理）→ 控制台 WorkDash 角色 → 第一个可用变量 | 编排用的模型中枢变量 |
| `DASHBOARD_DIGEST_MODEL_VARIABLE` | 跟随上面 | 早报用的变量（可换更强的模型） |
| `DASHBOARD_DIGEST_TIME` | `07:30` | 早报生成时间 |
| `DASHBOARD_MAX_CALLS_PER_DAY` | `8` | 编排每日调用上限 |
| `DASHBOARD_REASONING_EFFORT` | `none` | 透传给模型的 reasoning_effort |

## 降级

- 没有模型 / 调用失败 / JSON 不合法 / 引用了不存在的候选 → `rulesBoard()` 规则版面；
- 模型返回空版面但候选里存在高分项 → 不采信，改用规则版面；
- 某个数据源读取失败 → 该源标 `ok:false`，其余照常；全部失败时面板会明说「数据源读取失败」。

## 测试

```sh
node --import ./scripts/register-alias-hooks.mjs --test lib/dashboard/dashboard.test.js
```

（纯函数：时区、候选、规则版面、模型输出校验。）

## 回滚

- 版面无害：删掉 `.workdash/dashboard/` 即回到「冷启动」；
- 想彻底退回静态入口：把 `components/dashboard/DashboardHome.js` 里的
  `<SuggestionsPanel />` 换成原来的快捷入口 Panel 即可，其余模块不影响。
