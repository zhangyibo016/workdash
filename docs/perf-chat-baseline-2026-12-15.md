# WorkDash /chat 性能与稳定性排查报告（基线已测，未改任何代码）

日期：2026-12-15
生产环境：workdash 容器（127.0.0.1:3003，经 http://127.0.0.1:3003 同源入口），hermes 网关本机进程
测量工具：Playwright + CDP headless Chromium（脚本已入库 `scripts/perf/`，可复跑）

> 结论先行：headless 环境下聊天页本身很干净（浅色空载 ~0.1% CPU、堆 8–18MB、无长任务）。
> 用户体感的三大问题各有明确根因：
> 1. **空载 CPU ~10%** → 最大嫌疑是深色主题 StarField 常驻 60fps 全屏 canvas（实测 headless 就有 3–4% script，真机加 GPU 合成）+ /monitor 类页面常驻轮询；需用户真实浏览器数据确认 GPU 部分。
> 2. **内存 1.5GB** → headless 单页仅 8–18MB，未复现；需用户提供 Chrome 任务管理器截图定位构成（多页轮询/GPU/SW/长期会话）。
> 3. **切会话/切模型/发消息卡死、模型切换一直 loading** → 前端状态机有多处真实缺陷（S1–S9），全部有代码级证据，其中 S1/S2/S3 是主因。

---

## 一、测量方法

- 生产构建直测（不新建构建）：`http://127.0.0.1:3003/chat`，浏览器为 headless Chromium。
- CDP 采样：`Performance.getMetrics` 增量（ScriptDuration / TaskDuration / LayoutDuration / RecalcStyleDuration / JSHeap / Nodes / JSEventListeners）、`Memory.getDOMCounters`、`Profiler`（10ms 采样定位热点函数）、in-page `PerformanceObserver('longtask')`、WS 帧抓包计 RPC 延迟。
- 场景：空载（浅/深色）、打开最长会话（561 条消息 `20261130_181001_36ad46`）、会话切换、深链切换、模型切换、发送消息、流式输出、反复切页 ×8、9 个页面空载扫描。
- 脚本：`scripts/perf/{baseline,scenarios,probe,stability,stability2,v3,pages}.mjs`
  - 复跑示例：`node scripts/perf/scenarios.mjs --base http://127.0.0.1:3003`

## 二、实测基线

| 场景 | 实测结果 | 判定 |
|---|---|---|
| /chat 空载·浅色 | script 0.02–0.06% CPU；堆 8–14MB；动画仅 1 个一次性 `wd-word-tick`；DOM 5.5k 节点/1093 监听器 | ✅ |
| /chat 空载·深色 | script 0.496s/15s = **3.3%** + `fillRect` 0.8% + rAF；TaskDuration **22%**（StarField 全屏 canvas 60fps 常驻） | ⚠️ |
| 打开 561 条消息会话 | REST 1.18MB / 0.1s；前端渲染 ~34 轮（工具折叠为 WorkTrace）；**无 >50ms 长任务**；settle ~5s | ✅（但见 S7 丢消息） |
| 长会话内流式输出（~500 token） | script 2%；**4 个长任务（152/277/69/191ms，最大 277ms，见 §六分析）**；堆 15→18MB；流后空载正常 | ✅（渲染可接受） |
| 反复切页 ×8 | 瞬时冲到 32k 节点 / 11.8k 监听器 / 129MB total heap，**15–45s 后回落**到基线 5.5k/1093/12MB → 有回收延迟、无泄漏 | ⚠️ |
| 9 页面空载扫描 | /monitor **4.22% script / 6.37% task**（10 个 recharts + 5s 轮询，20s 内 14 个请求）；其余 8 页全部 <1% | ⚠️ 仅 monitor |
| 网关 RPC 延迟（当前负载） | `session.resume` ≤316ms、`model.options` ≤449ms、`profiles.list` ≤127ms，0 错误 | ✅ |
| 每次页面加载 | **1 个 React #418 hydration 报错**（`args[]=text`，3 次加载 3 次） | ⚠️ |
| 会话侧栏 | 200 行全量渲染（代码注释：50 条窗口曾导致“对话莫名消失”，有意保留 200）；**所有会话时间显示 1970 年 1 月** | ⚠️ bug |
| 侧栏可达性 | 最长会话（11/30 创建）**不在 200 行窗口内** | ⚠️ |
| **深链打开长会话** | 实测两次失败形态：①首次静默回退到默认会话（`?session=` 一次性尝试）；②一次完整卡死时间线：WS CONNECTING 4 次被 15s 超时掐断（"closed before the connection is established"），t≈80s 才连上并 resume 成功，期间 UI 停在 "connecting"、transcript 空 | ⚠️ 见 S10 / C2 |
| **连接层（间歇）** | 同一浏览器裸 WS 开连接 8–11ms；卡死 run 里应用侧 socket 停在 CONNECTING 15s×4 循环 → 疑网关瞬时拥塞（未证实，需网关日志），但前端在此期间的锁死是确定的（S3/S5） | ⚠️ |

服务器侧观察：hermes 网关进程 RSS **1.29GB**（Dec 12 启动，累计 CPU 66 分钟）——网关忙时（代码注释自述见过 72s 事件循环阻塞）会触发前端所有“可能正忙”容错路径，是切会话/发消息卡顿的外部放大器。

## 三、测不了、需用户提供的

headless 无法测 GPU 合成与真实浏览历史，以下请在日常使用的浏览器里做：

1. **1.5GB 内存构成**：Chrome `Shift+Esc` 任务管理器，截图 tab 进程 / GPU 进程 / Service Worker 各自内存+CPU，以及当时打开的页面清单。
2. **真实空载 CPU**：同上，分别记录**浅色**与**深色**主题下静置 1 分钟的 tab+GPU CPU%（验证 StarField/GPU 假设）。
3. **卡死现场**：下次切会话/切模型卡住时，DevTools Console + Network 的 WS 帧截图。

---

## 四、问题清单（按影响排序）

影响 = 出现频率 × 用户可感知程度。稳定性问题排前面：它们直接对应“切会话/切模型/发消息总是卡死、模型切换一直 loading”。

### A. 稳定性（主因）

| # | 问题 | 证据 | 修法 | 预期收益 | 风险 |
|---|---|---|---|---|---|
| **S1** | **发消息失败后 `running` 永不复位，composer 锁死**。`sendMessage` 先 dispatch `user.message`（reducer 置 running=true），随后 `ensureConnected` / `prompt.submit` 任一抛错都**没有 dispatch 复位**；Composer `canSend = !running` → 一条失败消息后永远转圈、发不出下一条 | `hooks/useHermesChat.js:852-883`（dispatch 后无 try/catch）；`components/hermes/Composer.js:70-76`；`lib/hermes/chatReducer.js:643`（置位）与 `:903-919`（仅显式 error dispatch 才清） | **按失败类别区分语义（确认要求）**：①**确定未发出**（本地连接错误 "gateway not connected"、切换守卫、附件中止——submit 从未到达网关）：dispatch error 复位 running + 上屏错误 + **保留输入框内容**；②**超时/结果未知**（RPC 120s 超时、WS mid-flight 断开——网关可能已在跑）：不复位 running，改为标记"结果未知"并触发一次状态对账（session.usage / resume inflight 快照），由对账结果决定终态，避免盲目复位导致重复发送 | 直接消灭"发消息卡死"的一大类；超时场景不产生重复消息 | 中（类别判定要准：以错误来源区分，gatewayClient 超时错误需带可识别标记） |
| **S2** | **切模型一直 loading**：`slash.exec` 用默认 RPC 超时 **120s**；冷重建 ~20s、网关忙更久 → spinner 挂 20s–2min；失败后 `modelSwitchRef` 只在 **resolve** 时清理（`promise.then`，reject 不清）→ 状态残留；期间所有 `sendMessage` 阻塞在 `await modelSwitchRef` | `hooks/useHermesModels.js:163-207`；`lib/hermes/gatewayClient.js:9`（120s）；`hooks/useHermesChat.js:873-875, 1487-1497` | 第一批：① ref 清理改 `.finally`；② `switching` 期间 picker 禁止二次选择。**第二批（确认要求）**：③ `commands.exec` 用更短超时（30–45s）；**超时后不回滚 pendingModel**——服务端可能稍后切换成功，改为主动重新查询当前模型（session.usage / session.info 回读），**以服务端为准**更新 UI | loading 有上界、失败立刻有反馈、不再连锁卡死发送；超时后 UI 与服务端最终一致 | 中（回读依赖网关响应及时；回读失败时保留"结果未知"提示而非回滚） |
| **S3** | **重连自动 resume 吃掉用户刚点的切换**：WS 抖动重连时 `scheduleReconnect` 无条件 resume `storedSessionId`（旧会话），bump generation 把用户正在切的会话链全部判 stale；reducer 对“点的还是当前会话”短路时**不清 pendingSessionId/switching** → 理论上永久卡 switching。**注入复现状态（T3）：该路径未复现卡死**——断线触发的错误分支清了 switching，且重连 resume 反而把切换救了回来；保留为防御性修复 | `hooks/useHermesConnection.js:61-66`；`lib/hermes/chatReducer.js:399-405`；注入：`scripts/perf/faultinject.mjs` T3 | 重连的 resume 在 `pendingSessionId` 存在时跳过；reducer 短路分支补清 pending | 防御性：覆盖其余未注入到的竞态序 | 低 |
| **S4** | **乐观高亮只在缓存热路径生效**：`resumeSessionInner` 的 local-first 快照（IndexedDB 命中）会立即 dispatch `history.loaded` 并带上 storedSessionId → 大多数点击高亮 ~1s 内已移动（注入实测）；但 reducer 的 `pendingSessionId` 从未传给侧栏，**本机从未打开过的会话**（无缓存快照）点击后高亮仍停在旧会话直到绑定落地 | `hooks/useHermesChat.js:469-478`（缓存快照路径）；`components/hermes/ChatWorkspace.js:268,488`；`components/hermes/SessionSidebar.js:239-240`；注入：T4 | activeId 改为 `pendingSessionId ‖ storedSessionId ‖ liveSessionId`（一行） | 冷缓存会话的切换也有即时反馈 | 极低 |
| **S5** | **`ensureConnected` 假成功 + 断连窗口发送无结果反馈**：socket 处于 `connecting` 态时直接返回；注入实测（T5）实际行为比原判定的"秒拒"温和——发送会等连接、首个重连 socket 开启即 flush，但若 socket 随即再断，**submit 结果未知且无任何提示、输入框内容已被消费**（违反"失败保留输入"）；重连抖动期间 composer 禁用 ~25s | `lib/hermes/gatewayClient.js:135-139`；注入：`scripts/perf/faultinject.mjs` T5 | connecting 态等待 open（带超时）或抛明确错误；"结果未知"反馈并入 S1 的对账语义 | 断连窗口发送行为可预期、结果未知可感知 | 低 |
| **S6** | **侧栏日期全是 1970 年 1 月**：`new Date(秒级epoch)` 被当毫秒（1797299626 → 1970-01-21），所有会话显示 "Jan 21/22"，无法靠时间辨认/找回会话 | `components/hermes/SessionSidebar.js:23-35`；实测 REST `started_at=1797299626`（2026-12-15）显示为 Jan 22 | 数值 < 1e11 时 ×1000 | 会话可辨认、可找回 | 极低 |
| **S7** | **>500 条消息的会话静默丢最老消息**：REST 默认页 500 条、`has_more:true` 无人续拉；561 条会话最老 61 条永不可见（rows=34<80 时连“显示更早”按钮都不出现） | 实测 `GET …/messages?offset=0` → `pagination.has_more:true`；`lib/hermes/transcriptSync.js:125-126`（replace 路径一次 fetch 不分页） | `has_more` 时按 next_cursor 续拉（可设上限防内存暴涨） | 长会话内容完整 | 中 |
| **S8** | **挂机 45s 后 runtime 回收 + 网关 reap 双重命中**：回来第一个操作要整套冷启动；`sendMessage` 无 4001 rebind 兜底（只有切模型有）→ 直接失败再叠加 S1 | `lib/agents/runtimePool.js:65-72`；`hooks/useHermesChat.js:801-883`（无 4001 分支） | sendMessage 捕获 4001 后 rebind 重试一次 | 挂机回来第一击不再失败 | 低 |
| **S9** | **快速连点两个会话时 WS 绑定 last-writer-wins**：旧 resume 的绑定可能后到，UI 显示 B、网关绑 A，B 的流事件全被 session_id 过滤丢弃 → 假死到重新切换 | `hooks/useHermesChat.js:648-649, 237` | resume 排队（上一切换 settle 后才发下一条）或绑回读 | 快速连点不再假死 | 中（排队会略慢连续切换） |
| **S10** | **`?session=` 深链一次性尝试、静默失败**（基线表实测两次失败形态）：200ms 固定延迟只试一次，`.catch(() => {})` 无提示；配合实测到的连接层卡死时间线（WS CONNECTING 4×15s 被掐、80s 后才 resume 成功），冷启动慢于窗口时用户落在默认会话且无任何提示 | `components/hermes/ChatWorkspace.js:48-55`；实测：`scripts/perf/stuck2.mjs` 时间线（frames: open@0.5s→closed@15.5s→…→resume@80.3s）；对照 run 一切正常（open@514ms） | 深链 resume 改为**等待连接就绪 + 指数退避重试（封顶 ~60s）**，期间显示"正在打开会话…"；最终失败给出明确错误 + 手动重试按钮 | 深链不再静默丢失；连接抖动后仍能到达目标会话 | 低 |

### B. 性能（对应 CPU/内存目标）

| # | 问题 | 证据 | 修法 | 预期收益 | 风险 |
|---|---|---|---|---|---|
| **P1** | **深色主题 StarField 常驻 60fps 全屏 canvas**：headless 实测空载 script 3.3% + fillRect 0.8%；真机叠加 GPU 合成，与 ~10% 空载体感吻合 | `components/visual/StarField.js:86-160`、`app/layout.js:67`；dark profile 采样 | 限帧 15–20fps（星场慢速漂移，肉眼无差）；已有 visibilitychange/reduced-motion 缓解保留 | 空载 CPU 预计降 60–70%；若用深色主题，这是 10%→<2% 的最大单一杠杆 | 低（视觉等效；改前给 20fps vs 60fps 对比确认） |
| **P2** | /monitor 空载 4–6%（10 个 recharts + 5s 轮询；已有可见性检查，但页面可见时一直跑） | 实测 4.22%/6.37%；`app/monitor/page.js:26,400` | 轮询间隔调大 / 图表分页 | 常开 /monitor 时省 ~4% | 低 |
| **P3** | 页面切换瞬时垃圾堆积（切回 /chat 后 32k 节点/11.8k 监听器，45s 后回落）——无泄漏但真机上表现为切页后数分钟卡顿 | 实测 growth 曲线（`scripts/perf/probe.mjs`） | 先定位来源（RSC 缓存/detached DOM），暂缓改 | 真机切页后顺滑度 | 中（需先定位） |
| **P4** | 每次加载 React #418 hydration 报错（text 不匹配） | 实测 pageErrors ×3 | dev 模式复现定位后修 | 消除 hydration 双渲染/闪烁 | 低 |
| **P5** | 每条用户气泡 `backdrop-blur-xl`（24px 实时重采样）+ composer 磨砂带常驻 blur —— **推测**（headless 测不了 GPU） | `components/hermes/MessageBubble.js:188`；`globals.css:1534,1545` | 若真机 GPU 数据证实，给出代价与替代方案再决定 | 长会话滚动/流式更顺滑 | 中 |

### C. 服务器侧（非前端，但放大所有卡顿）

| # | 观察 | 证据 |
|---|---|---|
| C1 | hermes 网关进程 RSS 1.29GB（Dec 12 启动，累计 CPU 66min）；代码注释自述见过 72s 事件循环阻塞 → “网关可能正忙”的 RPC 超时是切会话/发消息卡顿的外部放大器 | `ps aux`；`lib/hermes/api.js` 错误文案“（可能正忙）” |
| C2 | **间歇性连接卡死循环（实测一次完整时间线）**：4 个 WS 停在 CONNECTING 各 15s 被客户端超时掐断（"closed before the connection is established"），t≈80s 第 5 次才成功；期间 transcript 空、UI "connecting"、composer 锁定。同一时刻裸 WS（node 与浏览器）开连接均 8–113ms，服务器无空闲超时（40s 静默仍在线）→ 指向网关/桥接层瞬时拥塞（**未证实**，需网关日志佐证）；前端侧的恢复韧性由 S3/S5/S10 承担 | `scripts/perf/stuck2.mjs` 输出（frames 时间线 + console 警告 ×4）；对照 run `open@514ms` 正常；裸 WS 实验 3 次 8–11ms、node 40s 静默在线 |

---

## 五、修复顺序（已按确认调整）

**前置：故障注入复现（修前必做）**——S1–S5 目前只有代码证据，先用注入 harness 复现、修后用同一用例验证：
`scripts/perf/faultinject.mjs`（Playwright + addInitScript 包裹 WebSocket，按方法名注入）：
- T-S1：让 `prompt.submit` 直接报错 → 修前应复现 running 卡死/无法再发；修后应复位+保留输入。
- T-S1b：让 `prompt.submit` **延迟 130s**（超过 RPC 120s 超时）→ 结果未知场景；修后应显示"结果未知"并触发对账，不盲目复位。
- T-S2：`slash.exec` 延迟 30s → 修前 spinner 挂满延迟期、期间发送被阻塞；修后 loading 有上界、回读以服务端为准（第二批）。
- T-S3：切换进行中 1s 后真实断开 WS → 修前应复现 switching/pendingSessionId 卡死；修后应恢复并可继续操作。
- T-S5：断线窗口内立即发送 → 修前应复现秒拒+卡死叠加；修后应快速失败并保留输入。
- T-S4（观察项）：点击会话 B 后侧栏高亮变化时刻；修后应立即（乐观高亮）。
- T-S10：连接延迟场景下深链 → 修前落在默认会话；修后重试至成功或明确报错。

1. **第一批（低风险高收益，稳定性）**：S1（区分失败类别+保留输入）+ S2①(ref .finally) + S2②(并发互斥) + S3 + S4 + S5 + S6 + **S10（深链重试）**
2. **第二批（稳定性收尾）**：S2③（超时+服务端回读，不回滚）、S8（4001 兜底）、S7（分页续拉）、S9（resume 排队）
3. **第三批（性能）**：P1（StarField 限帧，先给对比确认）、P4（hydration）、P2（monitor 轮询）
4. **待用户提供数据后再定**：P3（切页垃圾）、P5（backdrop-filter GPU 代价）、内存 1.5GB 构成、C1/C2（网关侧，需网关日志）

每批改完：先跑对应故障注入用例验证，再跑同一套性能脚本（`scripts/perf/`）复测，无改善即回退。

### 修前故障注入复现结果（2026-12-15 实测）

harness：`scripts/perf/faultinject.mjs`（page.addInitScript 包装 WebSocket，拦截 JSON-RPC 帧：合成 error 响应 / 丢弃 / 延迟 / 主动 close）。原始数据 `/tmp/opencode/faultinject.json`。T1a/T1b 先真发一条消息绑定会话再注入（**未绑定的新会话不复现**：随后到达的 `session.bound` 事件会把 running 复位——这条路径本来就"自愈"）。

| 用例 | 注入 | 修前结果 | 与清单对照 |
|---|---|---|---|
| **T1a** 确定没发出 | 绑定会话内 `prompt.submit` 合成 error | ✅ **复现**：Stop 按钮常驻 11s+ 不复位、无法再发；**输入框内容被清空**；错误文案正常上屏（"发送失败：injected: prompt.submit failed"） | S1 全中：running 卡死 + 违反"失败保留输入" |
| **T1b** 结果未知 | 绑定会话内 `prompt.submit` 丢弃 → RPC 120s 超时 | ✅ **复现**：Stop 常驻整个 120s，超时后**仍不复位**（复测 10s 内 Send 一直不回来）；报错"request timed out after 120s: prompt.submit"；输入已清空——用户面对"结果未知"既不能重发也不能停止 | S1 超时分支：证实必须区分"没发出"vs"结果未知"，且现状两个都卡死 |
| **T2** 切模型慢 | `slash.exec` 延迟 25s | ✅ **复现**：切换期间发送被 `modelSwitchRef` 阻塞，消息在 ~38s 后才真正发出（25s 延迟 + 后续链路）；期间无任何可取消手段 | S2：loading 无上界 + 连锁阻塞发送 |
| **T3** 切换中断开 WS | 点击会话 B（resume 被延迟持有）7s 后真实 close | ❌ **未复现卡死**：composer ~1s 恢复、可继续切换。原因有二：① 断线触发错误分支清了 switching；② 重连后无条件 resume（S3 代码）反而把切换"救"了回来 | S3 的"switching 卡死"在**此注入路径**不成立——降级为防御性修复 |
| **T4** 侧栏高亮 | 同 T3（resume 被持有时观察高亮） | 高亮在 **~1s 内就移到 B**——但这是 `resumeSessionInner` 的 local-first 快照（IndexedDB 缓存命中，`hooks/useHermesChat.js:469-478`）立刻 dispatch `history.loaded` 带上了 storedSessionId。**缓存冷**（本机从未打开过的会话）时仍会停在旧会话直到绑定 | S4 降级：仅冷缓存会话有短暂延迟高亮窗口 |
| **T5** 断连窗口发送 | 杀当前 WS，重连抖动（新 socket 100ms 即被杀 ×3）窗口内发送 | 半复现：消息没有秒拒——发送在等连接，首个重连 socket 开启后同毫秒 flush 出去，但 **100ms 后 socket 又被杀 → 结果未知**；输入被消费、无错误提示；composer 禁用 ~25s 直到稳定重连。无卡死但违反"结果未知要可感知" | S5 表现比预期温和（ensureConnected 会等待而非秒拒），但输入消费 + 无结果反馈仍是问题 |

**对修复清单的修订**：
- S1：维持高优先级（T1a/T1b 都实锤）；修法不变（两态语义 + 保留输入）。
- S2：维持（T2 实锤阻塞链）。
- S3：从"卡死修复"降级为**防御性加固**——本次注入路径下重连 resume 反而救场；保留修复但不再声称"复现卡死"。
- S4：降级——缓存热路径已是乐观高亮，只剩冷缓存窗口；修法改为一行（activeId 包含 pendingSessionId），收益小。
- S5：重新定性——不是"秒拒卡死"，而是"结果未知无反馈 + 输入被消费"；修复并入 S1 的结果未知对账语义。
- 另注：复现期间再次撞上真实环境的 C2 间歇连接故障（一次 run 中应用 WS 停在 CONNECTING 15s+ 后 1006 关闭），harness 已加 `waitConnected` 闸门（最多等 120s）规避。

## 六、目标对照（当前 → 预期）

| 目标 | 当前状态 | 预期 |
|---|---|---|
| 空载 CPU < 2% | 浅色 chat 已达标（headless ~0.1%）；深色 ~3–4%+GPU（待真实数据）；/monitor 4–6% | P1 后深色达标；P2 后 monitor 常开达标 |
| 30 分钟内存 < 400MB 且不涨 | 前端单页 headless 8–18MB；切页垃圾有回落、无泄漏实测 | 待真实浏览器数据；P3 若定位到来源可进一步削峰 |
| 点击/输入响应 < 300ms | **流式输出实测有 4 个长任务（152/277/69/191ms）**——"打开长对话"场景无 >50ms 长任务（headless，34 轮全渲染）；277ms 分析见下 | 第一、二批修完后操作不再卡死；P1/P5 削合成层开销 |
| 切会话/切模型/发消息稳定 | 多处竞态/不复位缺陷（S1–S10）+ 间歇连接卡死（C2） | 第一批修完消灭主要卡死类；第二批收尾 |

### 流式输出的 277ms 长任务分析（实测数据 + 归因）

实测（`scripts/perf/v3.mjs`，561 条消息长会话内发送 "Count from 1 to 120…"）：
- 4 个长任务：t≈20.9s（152ms）、t≈21.4s（**277ms**）、t≈21.7s（69ms）、t≈24.6s（191ms）。
- 时间关联：t≈20.7s 是按下 Enter 的时刻——**4 个长任务全部落在发送后 4 秒内**，即"乐观上屏 + 首个 delta 渲染"窗口，而非流式中途。
- 277ms 任务的最可能构成（推测，基于代码路径）：`user.message` dispatch 触发整个 useHermesChat 树 commit（chatReducer.js:643 → ChatWorkspace/Transcript/SessionSidebar 全链）+ 新 assistant 气泡首次 Markdown 解析（react-markdown + streamReveal 尾部 800 字符切词 + KaTeX）+ `useSmoothText` 打字机首 tick 的追赶渲染（MessageBubble.js:46-78）。
- 归因验证状态：`scripts/perf/streamprof-long.mjs` 带采样 profile 复跑了 3 次，**3 次均未复现长任务**（同场景间歇性；空闲新会话发送为 0 长任务）。需在长会话内多跑几轮捕获后用 Profiler 精确归因——已列为第一批修完后的复测项。
- 判定：277ms < 300ms 目标线，且只发生在每轮回复的开头一次；对"输入响应 <300ms"的影响是边缘的。真正让用户觉得"卡死"的是 S1–S10 的状态机问题，不是这个渲染任务。
