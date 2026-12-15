# 微调训练场 · 施工账本 (v4 · 分块执行版)

> **本文档是唯一的恢复入口。** 新会话/被压缩后的我，先读这份再动手。
> 每完成一块：跑验收命令 → 在 §1 账本打 ✔ → `git add` 本模块文件 → commit。
> ⚠️ 本树有另一个会话在并发改文件（历史教训：mail 的 MailClient/serialize 曾被
> 19:25 的批量操作覆盖过）。**每个 WP 完成即 commit，未 commit = 有被覆盖风险。**

---

## 1. 施工账本（当前状态）

| WP | 内容 | 状态 | 验收命令（过了才打✔） |
|---|---|---|---|
| WP0 | 地基：目录/依赖/镜像/模型/健康门控 | ✔ 2026-10-14 | ft-python:latest 构建成功（加固 Dockerfile）；SmolLM2-135M/Qwen2.5-0.5B 已下载；门控三层上线：开工内存+负载、训练中节流/优雅暂停重排队、agent 爬取让路。`curl :3003/api/ft/summary` → machine 块 |
| WP1 | 数据库：0007 迁移 7 张表 | ✔ 已应用 | `docker exec workdash-db psql -U workdash -c "\dt ft_*"` → 7 rows |
| WP2 | 流水线 agent（expand→discover→crawl→score→build→train→evaluate） | ✔ 部署运转 | `docker logs workdash-ft-lab --tail 20` 见 `[ft] agent up`；discover 黑名单过滤+失败重回队尾；jsonb_set 修完 |
| WP3 | 训练内核 train_worker.py | ✔ 冒烟通过 | run1 done：holdout 2.235 < base 2.534，adapter 产物 + ft_models 行自动生成；crash 重试上限 3 |
| WP4 | 推理端 serve_worker.py + Playground 代理 | ✔ 冒烟通过 | POST models serve → 10s 内 ready=true → chat 2.5s 返回（135M CPU） |
| WP5 | API 路由 9 个 + lib/ft | ✔ 已部署 | `curl :3003/api/ft/summary` → JSON 含 machine 徽章数据 |
| WP6 | 面板 UI（/fine-tune 六 tab）+ 导航 | ✔ 截图验收 | `/fine-tune` 实况截图三张（任务列表/详情/模型仓）→ ~/workdash/ft/shots/ft-*.png；脚本 scripts/fine-tune-shot.mjs（host chromium 缺 CJK 字体，方框为截图产物非 UI bug）。健康徽章绿/黄/红已见绿档 load 0.36x |
| WP7 | 端到端首训：真实闭环 | ✔ 2026-10-14 | task2 全链闭环：discover 61→crawl 22→score 7 passed→build 21 样本(train16/eval5)→run2 done(loss 2.343, 4.9 tok/s, ~57min)→judge **n=5 win_rate 0%**（135M+16样本跑不过网关参考，诚实呈现）→模型仓卡片+Playground A/B 双路实测通过。task 模型 serving 中 |
| WP8 | 文档回写 + commit + 交付说明 | ✔ 2026-10-14 | 已提交 cf3ce75（健康门控+jsonb 批）+ 019727f（E2E 修复批+截图脚本+终账）；交付说明已给用户。遗留（有意）：compose.override.yml 混他会话改动未跟踪，不进 commit |
| WP9 | 资源监视器 + 报警（用户需求）+ task4 复测修复批 | ✔ 2026-10-14 | 迁移 0008（ft_metrics/ft_alarms）；train_worker 采样线程 10s/点（宿主负载内存+进程 CPU/RSS+step/loss/tok_s）+ 四条异常规则（高负载/低内存 60s 窗、loss 发散、吞吐塌陷 120s 窗，冷却 300s）；agent monitorPass：critical→Web Push 转发（http://app:3001/api/push/send）+ 心跳哨（running 断流>3min 报警，>5min 自愈转 crashed 续训）+ 机器让路事件报警；API /api/ft/metrics；UI Run 弹窗资源监视卡（4 sparkline+报警列表）+ 任务详情 AlarmStrip。**实战验证（task4 run3）**：08:56 并发负载把整机打到 10.27×核/内存 550MB（疑似他会话重活），训练被饿死、容器被重启、run 成 running 孤儿——监视器 5 条 critical 全命中（high-load×2/low-memory×2/heartbeat-lost），checkpoint 手动转 crashed 续训成功（epoch1 ckpt 完好，最终 30/32 done）。事后已把「断流>5min 自动转 crashed」写进 monitorPass（本次是人工兜底，下次自愈）。task4 全链 done：52 发现/45 抽取/14 质检过→21 样本→run3 done(holdout 1.8318<base 1.9037)→judge 0%(n=5,诚实)→模型3 serving。爬虫修复实测：chat() 429 退避重试×3、expand 兜底范文五站+查询变体、discover 解包 302 跳转链——expand 15q/4seeds、discover 71 docs 提前收。截图 ~/workdash/ft/shots/ft-monitor.png（含真实事故曲线+红色报警列表） |
| WP10 | 降门槛改版：向导+可视化+参数开放 | ✔ 2026-10-14 | 新建任务=四步向导：①场景模板卡(5个,点击填 topic+档位) ②「类」描述 ③速度档位卡(快速1h/标准3-6h/深度过夜,打包 base/target/quality/epochs/max_docs) ④高级设置抽屉(模式/基座/epochs/lr/lora_r/max_len/depth/eval_ratio/judge_n/llm_cap/auto_train/auto_serve/种子站,全 16 参数 POST 实测入库)。任务详情=PipelineViz 八节点流程图(每节点实时计数:词/篇/样本/步/题+状态色)+参数快照 chips+run 存在时内嵌 ResourceMonitor(否则 AlarmStrip)。语料 tab=质检分数直方图(ScoreHist 0-10 红黄绿)。模型仓卡=WinRateRing 胜率环+LossBars(holdout vs 基线条形,「比基线好 N%」)。后端接线：agent DEFAULTS+max_len/eval_ratio/judge_n/auto_serve/llm_cap(每任务预算)，stageEvaluate 支持 auto_serve=false 评测后归还在线位，discover BFS 深度=p.depth+1，INSERT ft_runs 带 max_len；POST 路由全钳制；详情 API 加 samples{train,eval}。截图 ft-{create,detail2,docs,models2}.png；自检 task5(建后即 cancel)。scripts/ft-ux-shot.mjs |
| WP11 | 门控收紧 + 模型下载 | ✔ 2026-10-14 | **收紧两档**（代码默认+compose.override env 双改，实测 printenv 生效）：开工内存 2600→3200MB、中途内存线 1400→1800、训练中节流 1.5×→1.0×、暂停 2.0×→1.5×、agent 爬取让路 2.0×→1.2×、agent 内存线 1200→1600。**下载**：train_one done 自动 zipdir(adapter)→runs/N/adapter.zip；「制作全模型」=POST /api/ft/models{action:merge} 置 progress.merge_request→worker 空闲时 do_merge(同样过内存/负载门控,merged=waiting-machine/merging/done/failed)→merged.zip(标准 HF 目录:config+model.safetensors bf16+tokenizer+chat_template，transformers/vllm 直接 load)；GET /api/ft/models/file?model_id&type=adapter\|merged 流式下载(app 已挂 /ft:ro 确认)；models 列表带 files{adapter,merged}存在性+mergedStatus。UI 模型卡三态按钮(⬇Adapter/⬇全模型/制作全模型·排队中·重试)。历史 run1-3 已补打包(9-18MB)；run3 merged 实测 214MB 下载 200。未合并 404 返回中文提示 |
| WP12 | UI 完全重写（用户：看不懂） | ✔ 2026-10-14 | FtClient.js 推倒重写，后端 API 零改动（仅 summary 加 servingModel 字段+machineHealth 阈值对齐 WP11 收紧值 1800/3200/1.0×/1.5×）。**信息架构**：5 tab → 2 tab（工作台/我的模型）。八节点流程图 → 四步人类叙事：①收集材料(expand/discover/crawl/score) ②制作教材(build) ③学习训练(train) ④考试验收(evaluate)，每步一句人话结果+点击展开技术细节(直方图/材料列表/loss曲线/资源监视/考试说明)。全状态中文化(STATUS_ZH/DOC_STATUS_ZH/ALARM_ZH 报警种类)；stage→人话生成器 stageSentence(含 waiting-memory/waiting-load/paused-machine/loading 四相位)；taskPct 四步加权进度条；顶栏机器健康胶囊中文(🟢空闲/偏忙/过载)。工作台=在线模型横幅+进行中卡+历史列表+首次三步引导；模型卡保留胜率环/对比条/三态下载。向导保留四步、参数标签全人话(学习轮数/例题数量/质检线/考题占比…)。日志/原始数据全部收进折叠区。**踩坑记录**：runs/[id] 返回 camelCase `lossHistory`/`evalResult`（非 snake）；stage_state 无 train_step/builtSamples 键（步数只在 ft_runs.progress）；models.serve 是 /v1/models 的 model 对象或 null（无 .ready）。验收：scripts/ft-redesign-shot.mjs 四截图 re-{home,detail-collect,detail-learn,models,create}.png 全渲染无 JS 报错。**用户反馈修正**：不要大白话，要的是重排——布局保留（双 tab+四段时间线+下钻），文案全部回退为技术中文：四段=语料采集/数据集构建/LoRA 训练/评测，上岗下岗→上线服务/下线服务，用功度→loss，例题→样本(train/holdout)，下载插件→adapter.zip/merged.zip，stageLine/报警/向导参数标签同步（lr/lora_r/max_len/depth/eval_ratio 保留英文键名+中文注），并恢复任务详情参数快照 chips（base_model/target_samples/quality_min/epochs/max_docs/judge_n）。截图重跑无 JS 报错 |
| WP13 | 微调质量诊断 + 0.5B 重训（用户：微调后连正常交流都做不到） | ✔ 2026-10-14 | **诊断（受控实验）**：①adapter 权重非零（420 张量 max_abs 0.042）②train/serve chat 模板与 eos 一致（`<|im_end|>`=id2，generation_config 同）③padding 标签屏蔽正确④holdout loss 确实降（1.90→1.83）——**管线无 bug**。裸基座对照实验：BASE 与 BASE+ADAPTER greedy 输出逐字相同（LoRA ΔW 相对基座太小，生成由基座主导）；SmolLM2-135M-Instruct **裸跑即输出英文模板信/破碎中文**（「您可以在年度放暑假的通知中查询所有放暑假的合法规决」）——135M 本身不具备中文交流能力，16 样本 LoRA 救不动。**0.5B 验证**：Qwen2.5-0.5B-Instruct 裸跑即产出结构完整中文通知 → 出路是换基座。**修复**：serve_worker 加 repetition_penalty=1.15 + no_repeat_ngram_size=6 + 显式 eos_token_id（复读收敛，实测 135M 不再机械循环）；FtClient 档位诚实标注（135M=仅验证流程，0.5B=中文可用推荐，1.5B=需 swap）；**发起 task7**：Qwen2.5-0.5B-Instruct × 学校放假通知文案（标准档 80 样本/150 篇），agent 已接 discover，WP11 门控下机器忙时自动让路，过夜出模型。另 Playground 网关 429 修复见 §2 网关行（5 次退避+中文报错+reply 字段修正） |
| WP14 | 专业模式控制台 + 过夜事故修复（网关换血/SQL bug/打分重试） | ✔ 2026-10-15 | **专业模式**：顶栏「专业模式」开关（localStorage 记忆）→ 第三 tab「专业控制台」四视图 3-5s 轮询：①任务矩阵（全任务×docStats 原始计数+llm_used+行内暂停/继续/重试/取消）+ 点行展开实况轨道（stage_state 原始 JSON / run 进度+loss spark / **参数在线编辑器** PATCH /api/ft/tasks/[id]（agent 每阶段重读 params，下一阶段生效；run 创建后 epochs/lr/lora/max_len/base_model 冻结）/ 日志尾 level 筛选）②语料抓取明细（task/status/q 筛选+分页+点行预览）③训练采样明细（全量 10s 采样表+CSV 导出）+全局报警流 level 筛选 ④系统面板（机器探针/门控阈值表/每任务 LLM 预算/推理服务状态）。任务详情弹窗 pro 态加 params/stage_state JSON。**过夜三连修**：① finishBuild `ceil($2*$3)` 两 unknown 参数乘法 PG 报「operator is not unique」→ task7 build 连败 12 次失败 → `$2::numeric*$3::numeric`；② **网关换血**：qwen3.7/3.8-flash 全下架（403 unknown_model_denied），新阵容 glm-5.3/glm-5.3-flash/deepseek-v4.1-flash，质检全挂→兜底 5 分→全被 7 分线杀→0 passed；全链默认改 **deepseek-v4.1-flash**（glm-5.3-flash 是推理模型关不掉思考，120 token 全烧 reasoning 返回空 content）+ chat() 加 403 自动发现 /v1/models 可用 chat 模型自愈 + 质检 maxTokens 120→600 + Playground 参考模型同步；③ 打分失败不再一次判死：瞬时故障留队列重试（drop_reason 记 打分失败xN），≥3 次才兜底取中。task7 已重置误杀语料重评（deepseek 评分理由精准，语料本身确多跑题页，可能诚实失败→retry 重爬）。截图 ~/workdash/ft/shots/re-pro-{tasks,docs,train,sys}.png |
| WP14b | task7 空数据集救援：自动重搜 + **reasoning_effort:none**（推理模型根治） | ✔ 2026-10-15 | task7 诚实失败「数据集为空」后三层加固：① **score 尾部自动重搜**：通过数 < max(3, 20%目标) 且 rediscover_rounds<1 且 LLM 预算 <70% → 清空 queries/discover_queue/cursor 回 discover 换一批来源（旧逻辑闷头进 build 失败）；② **手动重搜**：POST action `rediscover`（failed/paused/active 可用，重置发现态+轮数+1），UI 专业矩阵+任务详情加「重搜」按钮；③ **推理模型根治**：deepseek 思考偶发 6k+ 字符，max_tokens 内思考烧光→content 空/无大括号→「no json in reply」（评分/扩词 sporadic 失败真凶）。实测网关支持 **`reasoning_effort:'none'`**（思考 0 字符直出 JSON）→ chat() 加 reasoningEffort 选项，扩词/质检/judge 全关思考；合成长文保留思考+3000 token；chat() 另加「content 空回退 reasoning_content」「200 空响应(choices空)视为瞬态重试×5」。扩词 maxTokens 3000/评分 2000/judge 2000/ref 1600/合成 3000。第 6 轮重搜扩词成功：20 条多角度查询（场景细分+site: 定向），首篇 8 分通过，46+13 篇待评，负载回落后全速跑 |

**部署恢复指令**（新会话照抄即可）：
```bash
cd ~/workdash
# 1) 若镜像没建完/没建：
docker build -f services/ft-lab/Dockerfile.python -t workdash-ft-python:latest services/ft-lab
docker compose build app
# 2) 拉起：
docker compose up -d app ft-lab ft-train ft-serve
# 3) 下模型（一次性，~1.5GB）：
docker run --rm -v ~/workdash/ft:/ft -v $PWD/services/ft-lab:/work -w /work \
  --env-file .env workdash-ft-python:latest python download_models.py
```

## 2. 已确认的环境事实（别再重新探测）

| 项 | 结论 |
|---|---|
| GPU / 内存 / CPU | 无 GPU；8GB（可用~2.8–3G）；6 核；/data 剩 116G，**根盘只剩 9.6G**（禁止装大依赖） |
| **/tmp/opencode 会隔夜清空** | 构建日志/截图不持久。重要中间产物落 /data 或仓库内；恢复第一步永远是查 §1 状态表而非翻日志 |
| **网关 key 并发上限=1** | school 网关（192.0.2.10:4215）同一 key 同一时刻只允许 1 个 in-flight 请求，第 2 个立即 429 `concurrency_limit_exceeded`（实测 3 并发→1×200+2×429）。同 key 共享方：本机会话的 Agent 对话、ft-lab 流水线（扩词/质检/合成/judge）、Playground 参考模型。对策：agent chat() 已有退避重试；Playground 路由已加 5 次退避（3/6/9/12s）+中文报错；微调模型侧走本机 ft-serve 不占网关 |
| **sudo** | ❌ 无 → **系统 swap 加不了**。对策：训练内存门控 `FT_MEM_FLOOR_MB=3200`（WP11 收紧后，低于水位排队不开训；全组阈值见 WP11 行）+ compose `mem_limit/cpus`。若用户以后给 sudo：`sudo fallocate -l 8G /data/swapfile && sudo chmod 600 /data/swapfile && sudo mkswap /data/swapfile && sudo swapon /data/swapfile`（+fstab） |
| 搜索引擎 | ❌ DuckDuckGo 不通；✅ cn.bing.com/search / www.so.com/s / www.baidu.com/s 三引擎可用（agent 按序回退）。**UA 必须是浏览器串**：自报 `WorkDashFTLab/1.0` 连续批量搜索会被 bing 限流（fetch failed）。**bing 也会间歇 UND_ERR_CONNECT_TIMEOUT（数小时后自愈）**→ 别当成永久封禁。360/百度结果多为 302 包装链（/link?、baidu.php）且 360 有协议相对链 `//www.so.com/link?`：discoverOnce 已改为收集包装链→politeFetch 跟随重定向解包真身（每查询≤6 条）；只收直链的老逻辑=0 候选（task4 空语料根因之一） |
| **网关 429 瞬态** | school 网关并发限流返回 429 concurrency_limit_exceeded（他会话高峰所致）。expand 曾因此静默降级成 1 query/0 seeds → 全链 30 秒烧光报「数据集为空」。已修：chat() 内 429/5xx 退避 15s 重试×3；expand 无种子时兜底内置范文五站（diyifanwen/ruiwen/oh100/51test/fanwen）+ 查询<4 时用主题核心词派生「范文/模板/示例」变体 |
| **资源监视器** | 0008 迁移：ft_metrics（train_worker 采样线程 10s/点，独立 psycopg2 连接——psycopg2 非线程安全）+ ft_alarms（worker 规则直写；agent monitorPass 每 tick 扫 critical→POST app:3001/api/push/send 转发 Web Push + 心跳哨/让路事件报警）。UI：Run 弹窗 ResourceMonitor（负载×/CPU%/RSS/空闲 MB 四 sparkline）+ 任务详情 AlarmStrip。验证注入法：`INSERT INTO ft_alarms ... kind='self-test'` 看 API/UI，完删 |
| **整机卡死 → running 孤儿** | 无 swap 下并发重活可把 load 打到 10×核+、可用内存 <600MB，训练进程被饿死（探针也跑不动，让路门控失灵）、容器可能被重启。run 会卡 running 状态而 worker 只捞 queued/crashed → 永不续。已修：monitorPass 心跳断流>5min 自动转 crashed（worker 从 checkpoint 续，retry 上限 3）。**教训：给用户的轮询别挂 10 分钟级前台 sleep，整机卡死时命令会僵住**——用短查询多次轻量轮 |
| **ft-train/serve 可能无声退出** | 2026-10-14 两容器 exited(0/137) 2 小时无人知晓 → run 卡 queued。开训前第一步永远 `docker ps | grep ft-`，缺则 `docker compose up -d ft-train ft-serve`（restart 策略已是 unless-stopped） |
| **时间都是 UTC** | ft_* 表 created_at/progress.updated_at 均 UTC（本机 +8）。stage 日志时间对不上时先换算 |
| **训练 progress 节流** | train_worker 每 LOG_EVERY=10 micro-batch 才写一次进度 + 每 epoch 写 holdout → 小数据集可能 10+ 分钟停在 `{"phase":"loading"}`，只要 `docker top workdash-ft-train` 见 ~140% CPU 就是健康，不是卡死 |
| HF | ✅ hf-mirror.com（HF_ENDPOINT 环境变量） |
| pip | ✅ mirrors.aliyun.com（最快 0.14s）；torch 用 download.pytorch.org/whl/cpu |
| 网关 | `http://192.0.2.10:4215/v1`，chat 用 **.env 的 MEETING_LLM_API_KEY**；**无微调 API**。用量端点 /usage 用 SCHOOL_USAGE_API_KEY。**模型注册表会变**：2026-10-15 起 qwen3.7-flash/3.8-flash 全下架（403 unknown_model_denied），现阵容 `glm-5.3 / glm-5.3-flash / deepseek-v4.1-flash`（+embedding/rerank）。默认走 **deepseek-v4.1-flash**（FT_LLM_MODEL/FT_JUDGE_MODEL 可覆盖）；chat()/Playground 遇 403 自动 GET /v1/models 发现可用 chat 模型切换。**glm-5.3-flash 是推理模型**：思考关不掉，maxTokens 小于 ~500 会被 reasoning 烧光返回空 content——凡 JSON 质检/评分类调用 maxTokens ≥600 |
| **打分失败不判死（WP14）** | score 阶段单篇失败先留队列重试（drop_reason=`打分失败xN`），同篇 ≥3 次才兜底取中 5 分。旧行为一次失败即 dropped，网关夜间换血直接杀掉 task7 全部 27 篇。误杀恢复：`UPDATE ft_docs SET quality_score=NULL, status='extracted', drop_reason=NULL WHERE task_id=7 AND drop_reason LIKE '打分失败%'` + 任务 stage 回 score |
| **网关模型全是「推理模型」（WP14b 根治）** | deepseek-v4.1-flash 思考偶发 6k+ 字符，max_tokens 内被思考烧光 → content 空/无大括号 → extractJson 报 `no json in reply`（评分/扩词 sporadic 失败真凶；轻问题测试测不出来，必须用真实 prompt 验证）。**根治：请求体加 `reasoning_effort:'none'`（实测本网关支持，思考 0 字符直出 JSON）**，chat() 已加 reasoningEffort 选项，扩词/质检/judge 全关；合成长文保留思考。chat() 另有两道保险：content 空回退 reasoning_content；200 空响应（choices 空）视为瞬态重试×5。token 预算：扩词 3000/评分 2000/judge 2000/ref 1600/合成 3000 |
| **空数据集自动重搜（WP14b）** | score 尾部：通过数 < max(3, 20%目标) 且 rediscover_rounds<1 且 LLM 预算 <70% → 自动清 queries/discover_queue/cursor 回 discover 换来源重搜（不再闷头进 build 失败）。手动：POST /api/ft/tasks/[id] `{"action":"rediscover"}`（UI「重搜」按钮），第 2 轮起 expand prompt 自动注入「避开已用查询+换场景词」提示 |
| **PG unknown 参数运算符坑** | node-postgres 传 JS 数字=unknown 类型，`$2 * $3` 直接报 `operator is not unique: unknown * unknown`。SQL 里参数做运算必须显式 cast（如 `$2::numeric * $3::numeric`）。task7 build 阶段连败 12 次的根因 |
| DB | .env `DATABASE_URL=postgresql://workdash:...@db:5432/workdash`（compose 网络内主机名 db）；psql 调试：`docker exec workdash-db psql -U workdash` |
| 容器用户 | uid 1002（与挂载目录属主一致）；镜像个人版细节见 compose.override.yml |
| **训练吞吐（实测）** | SmolLM2-135M bf16 CPU：max_len=512 时 ~4.8 tok/s（16 样本×2ep×accum8 → 32 micro-batch ≈ 50 分钟）。128 长度冒烟仅 2 分钟。给用户的档位预期要按 512 长度算 |
| **evaluate 三坑（已修）** | ① stageEvaluate 原来直接打 serve，但没人把新模型置 serving → n=0 秒过。现自动上线本 run 模型+轮询 /health 就绪再 judge；② `fetchJsonOrThrow` 已返回 content 字符串，勿再取 `resp.choices`（二次解包=恒空）；③ discover BFS：栏目下探深度≤2、队列硬顶 260、翻页轮≤2（曾失控到 1059 项烧 40 分钟）、连续 20 败熔断报「疑似限流」 |
| holdout 被金丝雀吃光（已修） | finishBuild 原 `canary LIMIT 20` 把全部 eval 标成 canary → holdout 恒空、loss 对比失效（run2 实证 holdout_n=0）。已改为 eval 一半 canary 一半 holdout；run2 不回炉（canary A/B judge 不受影响） |
| 并发会话 | 另一会话同树工作。**只 add 本模块文件，永远不要 git add -A** |
| 待复验 | readability+turndown 对 runoob.com 的抽取测试上次被中断（非失败信号，超时而已，WP7 里顺带验） |

## 3. 交付形态（5 个新容器 + 1 个新面板）

```
personaldash-share-app（已有）┐
  ├ ft-lab   = app镜像 + node services/ft-lab/agent.js   ← 流水线状态机（热挂载）
  ├ ft-train = workdash-ft-python + train_worker.py      ← 队列消费，cpus:4 mem_limit:5500m
  └ ft-serve = workdash-ft-python + serve_worker.py      ← OpenAI 兼容 :3010（127.0.0.1 发布）
新依赖：pnpm 已装 cheerio turndown @mozilla/readability jsdom（进 app 镜像，需 rebuild）
新 env（.env.example 已注释说明，全部可选）：FT_ROOT_HOST_PATH FT_TICK_MS
  FT_LLM_CALL_CAP FT_MEM_FLOOR_MB FT_OMP_THREADS
Python 镜像依赖：torch(cpu) transformers peft datasets accelerate psycopg2-binary
```

**数据目录（主机 ~/workdash/ft = 容器 /ft）**：
`raw/`(HTML留档) `corpus/` `datasets/` `runs/<id>/adapter/` `models/<短名>/` `reports/task-<id>.md`
模型短名↔HF全名的映射只在 `download_models.py` 的 MAP：SmolLM2-135M-Instruct / Qwen2.5-0.5B-Instruct / Qwen3-0.6B / Qwen2.5-1.5B-Instruct。train/serve 都从 `/ft/models/<短名>` local_files_only 加载——**档位参数必须用短名**（UI BASE_OPTIONS 已对齐）。

## 4. 数据库（DDL 权威 = prisma/migrations/0007_ft_pipeline/migration.sql，已应用到 live 库）

| 表 | 作用 | 关键字段/约定 |
|---|---|---|
| ft_tasks | 「类」任务=状态机 | stage: queued→expand→discover→crawl→score→build→train→evaluate→done；status: active/paused/done/failed/cancelled；params(jsonb) 见 WP5 POST 校验；stage_state 计数器{queries,discover_queue,discover_cursor,discovered,crawled,scored,llm_used,build_doc_ids,train_step,report_path,judge_n} |
| ft_stage_logs | 阶段日志（面板详情） | level info/warn/error |
| ft_docs | 每 URL 一行 | status: stored→extracted→passed/dropped/dup/error；**raw html 落 /ft/raw/sha1(url).html**；content_hash=sha1(归一化md) 判重；quality_score 0–10 |
| ft_datasets | 版本化快照 | sample_count(train)/eval_count/status building→ready |
| ft_samples | 训练样本 | kind sft(messages jsonb user+assistant)/cpt(text)；is_eval；**canary=评测专用20条（不进训练）** |
| ft_runs | 训练任务队列 | status queued/running/done/failed/cancelled/crashed；progress(jsonb 心跳含 updated_at)；loss_history `[[step,loss]…]` 截断3000；checkpoint{step,epoch,path}；eval_result{holdout_loss,base_loss,canary_loss,suspect_data} |
| ft_models | 产物模型仓 | **partial unique index 保证全库仅一个 serving=true**（代码里先手动摘旧）；judge{win_rate,n} |

无外键的 task→run/model 关联用 ft_tasks.run_id / dataset_id 冗余记录。

## 5. 流水线细节（services/ft-lab/agent.js，自包含 CJS）

- **tick 模型**：每 FT_TICK_MS(5s) 取最老的一个 active 任务推进一步（chunked，重启安全；每 tick 有 try/catch，连续 12 次异常→failed）。全局串行=同 tick 只碰一个任务，训练天然串行（ft-train 一次一 run）。
- **expand**：LLM 扩词→`{queries:8-16, seed_sites:3-6}`（失败退回主题原句）。
- **discover**：队列元素 `{kind:search|sitemap|page,url,first}`。search 用 `cn.bing.com/search?q=&count=20&first=N`，cheerio 取 `li.b_algo h2 a[href^=http]`（resolveBingUrl 兜底解 ck/a base64）。sitemap 处理 urlset/sitemapindex（RSS 也能解）。每 5 个队列项自动追加一轮翻页。够 max_docs 或队列耗尽→crawl。
- **crawl**：每批 4 篇：robots 缓存判定→**每域 ≥1.2s 串行**→只收 text/html→存 raw→Readability→Turndown(60k 字截断)→content_hash 判重。够 target×2→score。
- **score**：每批 6 篇，LLM 打分 `{"score":int,"reason":…}`（extractJson 带围栏/收缩容错）；< quality_min→dropped；**通过数≥1.5×target 即「够用即停」**剩余 extracted 全标 dropped（省网关）。
- **build**：SFT=每篇取 passed doc（≤4000字）→LLM 生成 3 条 `{instruction,output}`→messages 存库；CPT=按段落切 ≥240 字块存 text。到 target×1.2 或语料用完→finishBuild：10% 随机切 eval、其中 20 条标 canary、置 dataset ready。**auto_train=false 则停在 done（只攒数据）**；否则插 ft_runs(queued)。
- **train 阶段**：agent 只轮询 ft_runs.status；done→evaluate。
- **evaluate**：serve 在线时跑 judge：eval sft 样本（≤15）同 prompt 喂 ft-serve(A) vs 网关 qwen3.7-flash(B)，qwen3.8-max 判 `{"winner":"A|B|tie"}`→win_rate 进 ft_models.judge；写报告 `/ft/reports/task-<id>.md`（含来源/耗时/loss/judge）。serve 不在线→judge 跳过，报告照写。
- **预算护栏**：每任务 stage_state.llm_used 累计 > FT_LLM_CALL_CAP(1500) → 任务 paused+warn 日志（人工 resume 即继续，计数器不清）。

## 6. 训练/推理内核（python，热挂载 /work，代码不进镜像）

**train_worker.py**：
- 轮询 ft_runs queued/crashed（ORDER BY id）→ **健康门控**（`machine()` 探针：MemAvailable + 整机 load1/核数）：开工前 `mem<FT_MEM_FLOOR_MB(2600)→waiting-memory`、`ratio≥FT_LOAD_PAUSE_RATIO(2.0)→waiting-load`；训练中每优化器步探测，`throttle` 档 sleep 让路，`pause` 档持续 `FT_CRITICAL_GRACE_S(240s)` → 存 checkpoint + status 回 queued + `phase=paused-machine`（水位/负载恢复后自动续训）→ train_one。
- ft-lab agent tick 头部同样让路：`load ratio≥FT_AGENT_LOAD_RATIO(2.0)` 或 `freemem<FT_AGENT_MEM_FLOOR_MB(1200)` → 本 tick 跳过（爬取/打分/训练派发全停）。serve 是让路例外（属业务侧）。面板 header 有健康徽章（/api/ft/summary → machine{load_ratio, mem_free_mb, level}）。
- torch.set_num_threads(FT_OMP_THREADS=4)（compose cpus:4 双保险）；bf16（FT_DTYPE 可切 fp32）；low_cpu_mem_usage；**手动循环**（非 Trainer）：LoRA(all-linear, r/alpha 从 run.lora)、梯度检查点、SFT 只对 assistant 段计 loss（apply_chat_template 双次编码定掩码边界）、cpt 全文。
- 每 10 step：重读 DB status（**cancel 落库→存 adapter 退出**）、写 progress{step,total_steps,epoch,loss(EMA),tok_s,eta_s,mem_avail_mb}+loss_history、同步 ft_tasks.stage_state.train_step。
- 每 epoch：save adapter 到 `/ft/runs/<id>/adapter` + checkpoint{step,epoch,path}。**crashed 自动重领**（心跳>5min 判 crashed），resume 从 start_epoch+样本游标继续。
- 终评：holdout loss（微调）+ `with model.disable_adapter()` 基线 loss + canary loss；`suspect_data = canary_loss > base_loss×1.5`（数据可疑标记）；建 ft_models 行（ON CONFLICT DO NOTHING）。
- SIGTERM/SIGINT → STOP 标志 → epoch 末落盘退出。

**serve_worker.py**：
- 后台线程每 10s 查 `ft_models WHERE serving ORDER BY id DESC LIMIT 1`，变了就重载（bf16+PeftModel.from_pretrained）。
- stdlib ThreadingHTTPServer :3010：`GET /health /v1/models`、`POST /v1/chat/completions`（非流式，apply_chat_template + generate max 512，temperature 透传）。无模型→503 带中文提示。
- ⚠️ adapter_path 存的是 `/ft/…` 逻辑路径，解析用 `removeprefix('/ft/')`（别用 lstrip，按字符集不安全——已修）。

## 7. API 契约（app/api/ft/*，全部 force-dynamic + 无鉴权（自用））

| 路由 | 方法 | 说明 |
|---|---|---|
| /api/ft/tasks | GET | 列表+每任务 passedDocs/allDocs/sampleCount 计数 |
| | POST | `{topic,mode,params{target_samples≤2000,quality_min,base_model,epochs,auto_train,seed_urls,max_docs≤1000}}` → 校验夹紧 → stage=queued |
| /api/ft/tasks/[id] | GET | task+logs(120)+docStats 分布 |
| | POST | `{action:pause\|resume\|cancel\|retry}`（retry=重置到 crawl 清 stage_errors） |
| /api/ft/docs | GET | `?task_id&status&q&limit&offset` 或 `?id=`（md 12k 节选） |
| /api/ft/datasets | GET | 列表或 `?id=`（随机 24 样例，canary/eval 标记） |
| /api/ft/runs | GET | 列表带 progress 摘要 |
| /api/ft/runs/[id] | GET / POST | 曲线(loss_history)+POST cancel |
| /api/ft/models | GET / POST | serve 健康探测（FT_SERVE_URL）；POST serve/unserve/delete（**serve 先全表摘旧再置新，唯一索引兜底**） |
| /api/ft/summary | GET | 各表状态计数+当前流水线游标（active 最早任务） |
| /api/ft/playground | POST | `{messages,model:'fine-tuned'→ft-serve(180s超时)\|'reference'→网关flash}` |

**UI**（/fine-tune，FtClient 六 tab：任务/语料/数据集/训练/模型仓 + 新建 Dialog）：
- 任务卡=StageStepper(8 段彩色条)+计数器；详情 Dialog=日志滚动+pause/resume/retry/cancel。
- 训练卡实时 step/loss/tok_s/ETA/内存水位；曲线=自写 LossSpark SVG（**没用 recharts**，虽然依赖里有）。
- 模型仓=holdout vs 基线+judge 胜率+金丝雀警告+「上线/下线」+Playground 对比提问（一次同发 fine-tuned+reference 双栏回答）。

## 8. 风险守则（执行中时刻对照）

1. **OOM/卡死拖垮全家桶**：无 swap → 三层健康保护（2026-10-14 加装）：① 开工门控（内存 2600 + 负载 2.0x）；② 训练中每优化器步 `machine()` 探针，load>1.5x 每步 sleep 25s 节流，>2.0x 或内存<1400MB 持续 4 分钟 → 存 checkpoint 优雅暂停回队（自动续训）；③ agent 爬取/质检在 load>2.0x 或 free<1200MB 时整 tick 让路。compose `mem_limit/cpus` 仍是硬顶。面板 header 有健康徽章（绿/黄/红）。用户给 sudo 加 swap 后可把 FT_MEM_FLOOR_MB 降 1500。
2. **网关烧钱**：llm_used 1500/任务硬顶；月 ¥100 与日常共享（用量面板可查，训练场理论一次任务几十毛）。judge 用 3.8-max 只在 evaluate 阶段 ≤15 次。
3. **文件被并发会话覆盖**：每个 WP 完成即 commit（只 add §10 清单文件）。历史：mail 两文件 19:25 被批量还原过。
4. **镜像与新依赖**：agent require 的 cheerio/jsdom/turndown/readability 必须进 app 镜像（pnpm add 后已需 rebuild，正在做）。lib/ft 是 import 链一部分，Next tracing 自动带上，但 **services/ft-lab 走热挂载**（compose 已配）。
5. **爬虫合规**：robots+1.2s/域节流+只抓 HTML、原文不进 git。UA 用浏览器串（自建串会被搜索引擎限流），以域名黑名单+抓取深度/队列上限自我节制，不追量。
6. 心跳丢失的 running 会被标 crashed 重领；resume 从 checkpoint step 起跳（可能重训少量样本，接受）。

## 9. 分块执行清单（当前会话从这里继续）

- [ ] **WP0 收尾**：查 `docker images` 两个构建是否完成（python: /tmp/opencode/ft-python-build.log、app: /tmp/opencode/ft-app-build.log）→ 未完成就等/重跑 §1 指令
- [ ] 跑 download_models.py（SmolLM2 先，Qwen0.5B 随后）
- [ ] `docker compose up -d app ft-lab ft-train ft-serve` + 各容器 logs 自检（agent up / ft-train up / serve listening）
- [ ] **WP5/6 验收**：curl /api/ft/summary、/fine-tune 200
- [ ] **WP3 冒烟**：直插一个微型数据集（10 条手写 sft 样本）+ ft_runs(queued, base=SmolLM2-135M-Instruct, epochs=1) → 盯 run done + ft_models 出现
- [x] **WP7 端到端**（2026-10-14 ✔）：task2「幼儿园家校沟通通知文案」全链闭环 → run2 done → judge n=5 win_rate 0%（诚实）→ 模型 serving + Playground A/B 实测通过。报告 /ft/reports/task-2.md
- [x] **WP8 截图**：scripts/fine-tune-shot.mjs（playwright-core+缓存 chromium；点任务行开的是模态，截模型仓前须 Escape）→ ~/workdash/ft/shots/ft-{tasks,task-detail,models}.png
- [x] **WP8 commit + 交付总结**（2026-10-14 ✔：commit 019727f；交付说明已发；账本全 ✔ 收账）

## 10. 文件清单（commit 只 add 这些）

```
prisma/migrations/0007_ft_pipeline/migration.sql
prisma/migrations/0008_ft_metrics/migration.sql
services/ft-lab/{agent.js,train_worker.py,serve_worker.py,download_models.py,Dockerfile.python}
lib/ft/db.js
app/api/ft/{tasks,tasks/[id],docs,datasets,runs,runs/[id],models,models/file,summary,playground,metrics}/route.js
app/fine-tune/page.js
components/fine-tune/FtClient.js
compose.override.yml .env.example package.json pnpm-lock.yaml   ← 共享文件！add 前
  git diff 检查是否混入他会话内容（package.json/lock 是 pnpm add 产生的，OK；
  compose/.env.example 只含我加的块则 OK，否则只 add 其余文件并在本账本记录）
docs/finetune-playground-plan.md docs/finetune-build-ledger.md（本文）
scripts/fine-tune-shot.mjs scripts/ft-monitor-shot.mjs scripts/ft-ux-shot.mjs scripts/ft-redesign-shot.mjs
```

## 11. 产品定义（给用户复述用，防丢上下文后跑偏）

用户的决策原话精神：**本机训练、任何"类"的网页数据全自动、自用实验台、能付出 1 天–1 周时间、
不需要人工审核**。交互 = 面板填一句「类」描述+档位 → 全自动 爬→洗→质检→建库→LoRA→评测→
模型仓一键上线 → WorkDash Chat 可选用。人只看报告。
