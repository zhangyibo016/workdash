# WorkDash 微调训练场 · 计划书 (v3 · 全自动流水线)

日期：2026-10-13 · 定位：**自用、完整可用**
交互模型：**设定一个"类"（主题），其余全自动** —— 自动发现网页、自动爬、
自动清洗质检、自动拼数据集、自动微调、自动评测出报告。无人工审核环节。

## 0. 目标定义（验收 = 一次点击的完整链条）

```
新建训练任务：填"类"描述（如"小红书风格育儿文案"/"校园通知文书"/"某论坛技术帖"）
    ↓ 全自动
关键词自动扩充(LLM) → 搜索引擎发现 URL(sitemap/RSS 优先) → 自动爬取
    → 自动抽取正文(HTML原文留档) → 自动清洗(去重/噪声/长度/语言)
    → 自动质检(LLM 打分，低于阈值丢弃) → 自动合成指令集(SFT QA / CPT packing)
    → 自动排队开训(LoRA，断点续训) → 自动评测(loss↓ + A/B judge 胜率)
    → 产出报告 + 注册为可用的 OpenAI 兼容端点
```

人只做三件事：**定义类、设阈值和规模、看最终报告**。中途面板能看各阶段实时进度，
但不存在"逐条审数据"的流程。

## 1. "训练任何模型"的诚实边界（CPU 物理定律）

本机：6 核 / 8GB / 无 GPU，/data 116GB。LoRA 训练吞吐 ≈ 6·P(参数B) ÷ ~60 GFLOPS
≈ **10/P tok/s**。500 条×400 token×3ep ≈ 60 万 token：

| 档位 | 参数量 | 权重内存 | 500 样本 SFT 耗时 | 体验 |
|---|---|---|---|---|
| 麻雀 | 0.1–0.2B (SmolLM2-135M) | <1GB | 3–5 h | 快速试一个"类" |
| 主力 | 0.5B (Qwen2.5/Qwen3) | ~1GB | 15–20 h | 过夜 |
| 大件 | 1.5B | ~3GB | 2–3 天 | 过周末 |
| 极限 | 3B int8 | ~4GB+swap | ~1 周 | 时间预算上限 |

规则：**decoder-only、HF 可下载、权重 ≲4GB 都能训**（不限厂商，基座从 HF 动态拉）。
>3B 面板直接拒绝并说明。爬取的语料规模不受训练限制（CPT 按周计划即可）。

## 2. 架构：任务状态机驱动的自动流水线

```
/fine-tune 面板（任务/语料/数据集/训练/评测/模型仓 六 tab）
      │ /api/fine-tune/*          ▲ Postgres ft_* 表 = 唯一事实源
      ▼                          │
ft-orchestrator (node, bridge 容器模式：串行阶段状态机)
 ├─ discover  关键词扩展(网关LLM) + 搜索引擎HTML解析(Bing/DDG) + sitemap/RSS
 ├─ crawl     抓取引擎(自带或独立容器)：递归、去重、robots、限速
 ├─ extract   readability→markdown（原文HTML留档，可自动重抽）
 ├─ clean     规则清洗(长度/语言/模板噪声/近重复simhash)
 ├─ score     LLM 质检打分(0-10)，按任务阈值自动取舍
 ├─ build     SFT: 分块→LLM合成QA(模板自动选) → 自动切分 train/eval
 │            CPT: 语料 packing 成 512-token 块
 ├─ train     spawn ft-trainer(python torch-CPU + PEFT)，tail progress.jsonl
 └─ evaluate  holdout loss + A/B judge(qwen3.8-max) vs base → 报告
                     │
                 ft-serve (python)：OpenAI 兼容端点(base+adapter)
                     └→ 一键注册进 llm_tiers/控制台 → Chat/agent/gbrain 可用
存储：~/workdash/ft/{raw, corpus, datasets, runs, adapters, reports}
```

- **阶段即状态机**：每个任务是 `discover→…→evaluate` 的 stage 序列，落库
  `ft_tasks/stages`；任何阶段失败自动重试一次，仍失败则暂停并高亮报告（无人值守≠无日志）
- **规模控制代替人审**：任务参数即护栏 —— 目标样本数（如 800 条）、抓取上限（如 3000 页）、
  质量阈值（如 ≥7/10）、域黑白名单、深度上限。到量即停
- **合规内置**：robots.txt、每域 1 并发 ≥1s、只抓 HTML、UA 自报；原文只落 /data 不进 git

### 2.1 "设定一类"的任务参数（新建任务表单即全部人工输入）

| 参数 | 默认 | 说明 |
|---|---|---|
| 类描述 | 必填 | 一句话，LLM 自动扩成 10–30 组搜索词 + 推荐站点种子 |
| 模式 | SFT | SFT(指令) / CPT(知识注入) / 混合(先CPT后SFT) |
| 目标样本数 | 800 | 到量自动停爬 |
| 质量阈值 | 7/10 | LLM scorer 低于此自动丢 |
| 基座模型 | Qwen2.5-0.5B | 档位表下拉，自动显示耗时预估 |
| 超参 | 模板 | 高级折叠（r/alpha/lr/epochs…），教学实验时才动 |
| 自动开训 | 开 | 关闭则停在数据集（想先看数据长什么样时） |

### 2.2 训练（ft-trainer，python:3.12-slim + torch-CPU + transformers + PEFT）
- bf16 + 梯度检查点 + batch≤2 + 流式读数据集；每 N step checkpoint，crash 自动 resume
- 进度协议 `runs/<id>/progress.jsonl`（step/loss/lr/tok_s/eta/内存水位）→ 面板曲线
- 队列全局串行（一次一训），nice=10 + cpuset 4 核 + mem_limit 5g

### 2.3 评测与报告（全自动）
- holdout 困惑度前后差；A/B judge：eval 集同 prompt 喂 base vs 微调，qwen3.8-max 判胜负
- 产出 markdown 报告（样本量/来源站点分布/质检通过率/loss 曲线/胜率）自动写回 vault
- 达标线（judge 胜率 ≥60%）由面板给出"建议注册/建议重训"标记，注册动作一次点击

### 2.4 部署（ft-serve）
- OpenAI 兼容 /v1/chat/completions，挂任意 adapter（135M ~30 tok/s，0.5B ~8–15 tok/s）
- 一键进 WorkDash「模型变量」→ Chat、agent、gbrain 直接选用

## 3. 分期与工作量

| Phase | 内容 | 工时 | 验收 |
|---|---|---|---|
| P0 地基 | swap、trainer 镜像、HF 基座下载、冒烟基准（实测各档 tok/s 校准耗时表） | 0.5–1d | 命令行 10 样本训通 |
| P1 发现+抓取 | 关键词扩展、搜索引擎解析、sitemap/RSS、递归爬虫、robots/限速、原文留档 | 2–3d | 给一个"类"描述 → 自动产出一批干净 md 语料 |
| P2 清洗+质检+建库 | 规则清洗、LLM scorer 阈值取舍、SFT 合成 + CPT packing、自动切分版本化 | 1–2d | 同主题 → 自动产出 ≥N 条合格数据集 |
| P3 训练内核 | train.py(SFT+CPT+resume+progress)、基座档位校验与耗时预估 | 1–2d | 麻雀档过夜完成，loss 明显下降 |
| P4 编排+面板 | 0007 迁移、ft-orchestrator 状态机、/api、六 tab（任务一键链式跑通） | 2–3d | **新建一个"类"→ 全程无人干预 → 出模型出报告** |
| P5 评测+部署 | judge 流水线、报告写回 vault、ft-serve、注册进控制台 | 1–2d | A/B 胜率表 + 微调模型在日常 Chat 可用 |
| P6 实验台 | 同"类"多档消融（lr/rank/阈值/数据量）、定时增量再训 | 1–2d | 一键对比实验出矩阵报告 |

总计 ~9–13 个工作日。P4 完成即达成核心目标（一句话→可用模型）；P5/P6 是完整化。

## 4. 风险与守则

- **自动化的失控面**：任务参数即护栏（抓取上限/样本上限/阈值）；orchestrator 全局
  并发 1 任务；每阶段有 token/时长硬顶（如 discover 阶段搜索请求 ≤500 次）
- **内存**：8G swapfile(/data) + mem_limit；面板显示内存/swap 水位；≥1.5B 训练时
  建议暂停非关键容器（面板给提示）
- **磁盘**：一切落 /data（根盘剩 9.6GB）；HF_HOME/tmp 重定向；raw HTML 保留期 30 天自动清
- **网关预算**：关键词扩展/质检/合成/judge 都走 school 网关，训练场月度硬顶 ¥15
  （月额 ¥100 内划小头），到顶自动暂停并在面板标黄
- **质量兜底替代人审**：scorer 模板 + 抽检机制——每任务随机留 20 条"金丝雀样本"
  在评测集中单独看，微调后对金丝雀的 loss 异常即标记"数据可疑"
- **合规**：robots + 限速 + 仅个人学习用途；面板任务详情展示来源域名清单以备追溯
- **无鉴权面板**：删除任务/语料/模型二次确认；训练花电费不花钱，风险可接受

## 5. 开工顺序

P0 + P1 并行启动（镜像构建等待期即爬虫开发期）。第一周结束的可交付：
**输入一个"类"描述 → 自动完成发现/抓取/清洗/质检/建库，产出数据集**；
第二周接上训练与评测，达成"一键链"。

需要你提供（不阻塞开工）：先想好 1–2 个具体要训的"类"（一句话描述即可），
P1/P2 完成后立即拿它们做首条全流程试验。
