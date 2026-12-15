# GBrain 记忆连接与自动化设计

Status: 13.2 第 1–4 步已回填并验收；转录时规范化 + sync 自动 frontmatter 抽取已接通，继续做匹配与会前预填
Owner: WorkDash / GBrain  
Last updated: 2026-12-11  
Scope: GBrain 页面、链接、人物、会议、课程、学科，以及 WorkDash 记忆图谱的读取与展示。

---

## 0. 文档使用方式

这份文档是后续对话的**持续上下文**，不是一次性记录。

- 每次讨论出新的规则、决策、发现问题或落地进展，都要实时更新到这里。
- “已确认”写进决策；“待确认”放进第 14 节。
- 代码改了，就在第 11、12 节补上文件和行为。
- 不要让口头结论只留在对话里。

---

## 1. 背景

GBrain 的价值不只是“把东西存起来”，而是**在不同的事与事之间建立连接**。

这次讨论从一个具体问题开始：

> `life/events/2026-11-11-fc1664d5` 在 WorkDash 里看不到，而且它没有连到李四。

排查后确认，这不是 WorkDash 截断，而是 GBrain 的跨来源链接没有生成：

- 事件页在 `conversations` 来源
- 人物页在 `vault` 来源
- GBrain 默认只连接同一个 source 内的页面
- `event.who` 只是名字数组，不会自动变成 `people/...` 链接

后来做了第一版修复，并进一步讨论出：**会议是枢纽、学科是分类线索、所有规则都要自动化**。

### 1.1 讨论时间线

| 阶段 | 讨论/动作 | 结果 |
|---|---|---|
| 1 | Memory Graph 要不要只画人物 | 否，必须覆盖实体、事件、证据三层 |
| 2 | 250 节点截断 | 新增“完整图谱”，关闭节点/边数上限 |
| 3 | 李四事件连不到人物 | 确认是跨 source 无链接，不是 WorkDash 截断 |
| 4 | 跨来源修复 | 打开 `link_resolution.cross_source`，新增 819 条跨来源边 |
| 5 | `event.who` 不生效 | 受控回填 66 条 `event-who` 边 |
| 6 | 事件页在 WorkDash 看不到 | 确认是 DB-only 页，Vault Browse 看不到；图谱可搜索聚焦 |
| 7 | 文件夹含义 | 明确文件夹不是类型，类型看 `type:` |
| 8 | 学科叫法不统一 | 提出 subject / course / lesson 三层，统一到“数学”等学科 |
| 9 | English Win time / 督导 / 听力 | 明确分别为 CCA、课后辅导、其他，不归英语学科 |
| 10 | 会议类型混乱 | 明确四类：课堂纪要、讲座、任务会议、其他 |
| 11 | 连接靠一次性 SQL | 明确后续必须自动化，规则表 + 规范化 + GBrain 原生抽取 |

---

## 2. 核心原则

1. GBrain 是记忆和关系的唯一事实来源。
2. WorkDash 只读 GBrain，不写 GBrain。
3. 人工确认的关系优先于自动推断。
4. 自动连接必须带来源、置信度和规则版本。
5. 不把“同一天”当作充分条件，必须有第二个线索。
6. 低置信度先进候选池，不直接进正式图谱。
7. 不为了“看见”把数据库页批量物化成 Markdown 文件。
8. 会议纪要里的 Action Items 留在纪要内，不自动生成任务卡。
9. 承诺台账只存 WorkDash，不进 GBrain。
10. 文件夹只是存放位置，真正的记忆类型看 `type:`。

---

## 3. 当前 GBrain 结构

### 3.1 Sources

| Source | 类型 | 页面数 | federated | 说明 |
|---|---|---:|---|---|
| `vault` | 本地 Markdown | 6448 | false | `$HOME/brain` |
| `conversations` | 数据库来源 | 2656 | true | Hermes、事件、对话等，多数无本地文件 |
| `default` | 空来源 | 0 | true | 目前未使用 |

关键问题：

- `vault` 不是 federated，默认跨来源搜索可能看不到人物、会议等页面。
- `conversations` 里大量页面是 DB-only，没有 `source_path`，不会出现在 Vault Browse。

### 3.2 页面类型

当前 9104 个页面（2026-12-11 实测）：

| 类型 | 数量 | 含义 |
|---|---:|---|
| `atom` | 5476 | 从会议/对话中抽出的结论、洞见、原话证据 |
| `source` | 1548 | 钉钉消息、Hermes 会话、云谷数据等原始来源 |
| `event` | 1203 | 发生过的事件、决策、谈话、纪事 |
| `conversation` | 668 | Hermes 会话/日汇总 |
| `person` | 55 | 人物 |
| `task` | 46 | 任务 |
| `lesson` | 31 | 课程总结 |
| `concept` | 31 | 概念/主题 |
| `meeting` | 20 | 会议页 |
| `note` | 16 | 笔记/总结 |
| `media` | 4 | 媒体 |
| `project` | 3 | 项目 |
| `company` | 3 | 历史遗留的公司页，和“不保留公司实体页”的规则冲突，待处理 |

### 3.3 记忆图谱三层

| 层 | 类型 |
|---|---|
| 实体层 | `person`, `project`, `concept`, `company` |
| 事件层 | `event`, `conversation`, `meeting`, `task`, `lesson` |
| 证据层 | `source`, `atom`, `media`, `note` |

Memory Graph 必须覆盖全部三层，不能只画人物关系。

---

## 4. 文件夹与记忆类型

文件夹不是类型。类型由 frontmatter 里的 `type:` 决定。

| 文件夹 | 内容 | 类型 | 图谱层 |
|---|---|---|---|
| `people/` | 人物页，身份、别名、关系、钉钉 ID | `person` | 实体层 |
| `projects/` | 长期项目，如 GBrain、信奥 | `project` | 实体层 |
| `meetings/` | 会议/面谈，含参会人、Action Items | `meeting` | 事件层 |
| `tasks/` | 任务/待办页 | `task`，少量 `concept` | 事件层 |
| `life/events/` | 事件、决策、谈话、纪事 | `event` | 事件层 |
| `atoms/` | 从会议/对话中提炼的小结论和证据 | `atom` | 证据层 |
| `dingtalk message/` | 钉钉群聊/单聊按天归档 | `source`，少量 `concept` | 证据层 |
| `hermes sessions/` | Hermes 会话导出 | `source` | 证据层 |
| `yungu/` | 云谷课件、快照、规划等 | `source`，少量 `media`/`concept`/`meeting` | 证据层 |
| `Class Summary/` | 课程总结 | `lesson` | 事件层 |
| `English Learning Center/` | 听写/对话总结 | `note` | 证据层 |
| `tmp/` | 临时目录 | 不索引 | — |

容易被误认的“文件夹”：

- `conversations/...` 不是本地目录，而是 `conversations` source 的数据库页面。
- `life/events/` 只是路径，不代表所有 event 都有文件。1203 个 event 中约 1098 个只在数据库。
- `source_path` 为空 = 该页只在数据库，不在 Vault Browse；当前共 3555 个 DB-only 页。

---

## 5. 为什么 WorkDash 看不到某些页面

以 `life/events/2026-11-11-fc1664d5` 为例：

- 页面在数据库中存在，类型 `event`
- `source_id = conversations`
- `source_path = null`
- `$HOME/brain/life/events/` 下没有对应 `.md`

结果：

| 入口 | 是否能看到 | 原因 |
|---|---|---|
| Vault Browse | 否 | 文件浏览器只显示真实文件 |
| Vault Search | 能搜到，但打开会失败 | 搜索会为 DB-only 页拼出 `.md` 路径，文件不存在 |
| Memory Graph | 能，但默认视图不显示 | 默认以张三为中心、1 跳、250 节点；该事件是 2 跳 |

当前查看方式：

```text
记忆图谱 → 搜索框粘贴 life/events/2026-11-11-fc1664d5 → 聚焦
```

实测会显示：

- 事件
- `people/li-si`
- `people/zhang-san`
- 对应的 Hermes 会话
- 事件 → 李四、事件 → 会话两条边

### 5.1 待做的展示方案

推荐：**WorkDash 增加“仅数据库页”只读入口**。

- 搜索结果标出“仅数据库”
- 点开后读取 GBrain `pages.compiled_truth`
- 禁止编辑、禁止下载
- 提供“在记忆图谱中聚焦此页”

不推荐把 1098 个 event、668 个 conversation、1789 个 atom 全部物化成 Markdown 文件。会造成文件污染和双写冲突。

---

## 6. 跨来源链接：已完成的第一版

### 6.1 问题

GBrain 默认 `link` 只能同 source。`conversations` 的事件无法连到 `vault` 的人物。

### 6.2 修复

打开跨来源链接解析：

```bash
gbrain config set link_resolution.cross_source true
```

然后对 `conversations` 跑全量 mention 抽取：

```bash
gbrain extract links --by-mention --source db --source-id conversations --json
```

结果：

- 新增 819 条跨来源链接
- 李四两篇纪事均连到 `people/li-si`
- 同时连到对应 Hermes 会话

### 6.3 `event.who` 回填

`event.who` 是嵌套字段，mention pass 不会直接读取。第一版做了受控回填：

- 只匹配人物页标题或别名
- 新增 66 条 `link_source = event-who` 的 `mentions` 边
- 带 `origin_field = frontmatter.event.who`

### 6.4 当前链接数据

截至 2026-12-11：

| 指标 | 数量 |
|---|---:|
| 总有效链接 | 11904 |
| 跨来源链接 | 885 |
| 带 `who` 的 event | 1203 |
| `event-who` 兼容边覆盖的 event | 63 |
| 会议页 | 20 |
| 会议页连到人物 | 8 |
| 会议页主动连到 event/lesson | 0（事件 → 会议已有 110 条） |

### 6.5 仍然存在的问题

- `who` 里大量是 `hermes`、`user`、`assistant`、`students`，不是具体人名。
- 有些名字没有人物页，或只有昵称。
- 会议页 `Attendees` 是大写，GBrain 原生只认小写 `attendees`。
- `vault` 未 federated，默认搜索可能看不到人物/会议。
- `link_resolution.global_basename` 未开启，裸 `[[张三]]` 不能跨目录解析。

---

## 7. 人物页规则（历史决策）

### 7.1 身份

- 人物页写英文名；中文名可作标题或别名。
- `role` 是社会身份，`relation` 是跟 Zhang San 的具体关系，两者分开。
- 老师科目写具体课程名，不只写“老师”。
- Bob 写“栖云 G10 班主任”。
- 其他老师不出现“栖云 G10”。
- 确认老师时参考云谷课堂；有任课记录才写“我的某老师”。
- 云谷课堂没有任课记录的学科老师，标明“不是我的老师”。

### 7.2 创建与候选

- 通讯录优先作为真名、部门、userId 来源。
- 通讯录命中 → 正式人物页。
- 聊天能确认但通讯录没有 → `status: stub` + `needs_verification: true`。
- 只有昵称 → 候选池，不直接建正式页。
- 机器人/系统账号排除。
- 不能把“通讯录里的学生”直接当成“栖云 G10 同学”；以官方 24 人名单和实际群成员为准。

### 7.3 已确认修正

- `张东`：我的数学老师，`is_my_teacher: true`。
- `孟春绮`：只保留“寄宿部主任”，去掉数学老师身份。
- `李绎`、`金雨辰`、`Chad Allen`、`Ben Lorentz`：我的老师。
- `好莉`：英语听力督导，云谷课堂无任课记录，不是任课老师。
- `王五`、`赵七`、`孙八`：英语班。
- 其余 6 名新学生：班级待确认。
- `Ben Lorentz` 通讯录名是 `Benjamin Lorentz`。
- `Chad Allen` 实际为 `Chad Gregory Allen`。

### 7.4 未决

- `王六` 是否就是 `王五 Iris Wu`。
- 另外 6 名学生的准确班级：`高雨琪`、`王雨辰`、`于煊怡`、`韩煦`、`朱驭临`、`单奕潇`。
- 是否移除 Markdown 末尾的 `## Links` 段；若移除，需要验证 `gbrain sync` 不会重新写回。

---

## 8. 分类模型：学科、课程、课次

同一节课有很多叫法，但不能把所有叫法压成一个字段。

建议分三层：

```text
学科 subject   数学
课程 course    荣誉预备微积分-G10-I
课次 lesson    2026-10-18 12:00 这一节
```

### 8.1 字段

```yaml
subject: 数学
course: 荣誉预备微积分-G10-I
course_aliases:
  - 预备微积分
  - 荣誉预备微积分
  - 荣誉预备微积分1
  - Honors Pre-Calculus
```

老师页：

```yaml
subjects: [数学]
courses: [荣誉预备微积分-G10-I]
```

旧的 `Subject` 字段保留兼容；新逻辑只认 `subject` 和 `course`。

### 8.2 学科映射

| 原始叫法 | 统一学科 | 课程 |
|---|---|---|
| 预备微积分 / 荣誉预备微积分 / 荣誉预备微积分1 / 荣誉预备微积分-G10-I / 数学（荣誉预备微积分-G10-I） | 数学 | 荣誉预备微积分-G10-I |
| S-Academic-English-1-I / S Academic English 1 I / Academic English | 英语 | S-Academic-English-1-I |
| 荣誉物理 I | 物理 | 荣誉物理 I |
| 语文 I | 语文 | 语文 I |
| 荣誉全球理解研究：历史、地理与社会 I | 全球理解 | 同名课程 |
| 大学AI建模与算法-I / 大学AI建模与算法 I / AI建模 | AI建模 | 大学AI建模与算法-I |
| 大学软件工程 I / 软件工程 | 软件工程 | 大学软件工程 I |
| 设计 I | 设计 | 设计 I |
| 体育 I | 体育 | 体育 I |

### 8.3 非学科类别

`subject` 只服务“学科课程”。其他活动单独归类：

| 名称 | category | subject |
|---|---|---|
| English Win time | CCA | 空 |
| 计算机社 | CCA | 空 |
| 英语督导 | 课后辅导 | 空 |
| 英语听力 | 其他 / 未分类 | 空 |
| 英语班 / 栖云 G10 | 班级事务 | 空 |
| 班会 | 班级事务 | 空 |
| 未来规划 | 升学指导 | 空 |
| 寄宿 / 晚自习 | 生活管理 | 空 |
| 培训营 | 其他 | 空 |

关键规则：

- **English Win time 算 CCA，不算英语学科。**
- **英语督导算课后辅导，不算英语学科。**
- **英语听力既不是 CCA，也不是课后辅导，归其他/未分类。**
- 点“英语”只出现学术英语课程，不混入 CCA、督导、听力。

---

## 9. 会议分类

会议分四类：

```yaml
meeting_kind: 课堂纪要 | 讲座 | 任务会议 | 其他
```

| 类型 | 识别线索 | 主要连接 | 不该连 |
|---|---|---|---|
| 课堂纪要 | 课程/学科/老师；Lesson、Tutorial、Class；和 Class Summary 同天同课程 | 学科、课程、老师、同时间 lesson | 项目、任务 |
| 讲座 | 讲者、主题；Lecture、Talk、Sharing、Info Session | 讲者、主题、主办方、听众 | 课程作业、任务 |
| 任务会议 | 参会人、项目、Action Items、Decisions；Briefing、Review、Discussion、Guidance、Planning、Sync | 人、项目、相关事件 | 学科、课程（除非明确） |
| 其他 | 1:1 语音通话、个人事务、临时沟通 | 参与人、来源 | 不强行连学科/项目 |

现有 19 个会议的初步分类：

- 课堂纪要约 7 个
- 讲座约 2 个
- 任务会议约 6 个
- 其他约 4 个（语音通话）
- 另有 1 个 `yungu/...` 会议页是任务会议重复记录

### 9.1 课堂纪要与 Class Summary

不要合并删除，分工：

- 会议页 = 原始记录
- Class Summary = 整理后的课程总结
- `Class Summary → 会议页` 使用 `derived_from`

### 9.2 Action Items

会议纪要里的 Action Items 留在纪要内，不自动生成任务卡。

### 9.3 会前日程预填：从钉钉日程带出时间、主题、出席人

> 2026-12-11 讨论。目标不是“转写后猜出席人”，而是在转写前把钉钉里已经有的日程信息带进来，让用户确认一次。

#### 结论

可行，而且现有基础已经够用：

- `dws calendar event list` 已验证能直接返回 `summary`、`start`、`end`、`organizer`、`attendees`、`location`、`status`。
- 参会人字段包含 `displayName`、`userId`、`responseStatus`、`optional`、`self`，足够做筛选。
- 现有录制预览和上传表单已经有“科目 / 参会人”输入框；流式上传已经有 `enqueue:false` + `awaiting-confirmation` 的确认闸门。
- 不需要新建一套日历同步，也不需要等 CalDAV。当前 `caldav_sources` 是空的，但 `dws calendar` 本身可用。

#### 三类来源，可信度不同

| 来源 | 能拿到什么 | 可信度 | 用法 |
|---|---|---|---|
| 钉钉日程 | 标题、起止时间、组织者、被邀请人、地点、状态 | 高 | 直接预填，用户确认 |
| 群里的讲座卡片/海报 | 文本、图片、链接 | 中 | 抽取成候选，必须确认 |
| 转录内容 | 说话里提到的名字 | 低 | 只做补充候选，不直接定稿 |

“讲座”如果本身是钉钉日程邀请，就走日程这条高可信路径；如果只是群里发的卡片或海报，就只能做候选，不能自动当会议。

#### 规则和模型的分工

不是所有东西都能写成规则，也不应该硬写成规则。分工是：

- **规则负责收窄和硬约束**：时间窗、消息类型、日程状态、去重、人物库精确匹配、字段格式。
- **模型负责语义判断**：这条消息是不是讲座、这段文字里的时间/讲者/方向是什么、多个日程里哪个最像本次录制、哪些人可能实际到场、显示名是不是同一个人。
- **两边都不直接定稿**：规则筛出候选，模型给出判断和证据，最后用户勾选确认。

| 环节 | 规则做什么 | 模型做什么 | 谁定稿 |
|---|---|---|---|
| 找候选消息 | 时间窗、群、消息类型、关键词 | 判断“是不是讲座/会议”，抽取时间、主题、讲者、方向 | 用户确认 |
| 选日程 | 时间重叠、`cancelled`/`declined` 过滤、循环实例去重 | 多个候选时排序，判断哪个更像本次录制 | 用户选择 |
| 识别参会人 | 过滤 `self`/`declined`/`optional`，人物库精确匹配 | 处理显示名变体，从上下文判断谁可能实际到场 | 用户勾选 |
| 标题/分类 | 空标题、“新建日程”降级、枚举校验 | 从标题和正文推断主题、`category`、`meeting_kind` | 用户可改 |
| 新人物 | 人物库搜索、重名检测 | 判断“李四cicy”和“李四”是否同一人，给候选 | 用户确认/建人物页 |
| 转录补人 | 已知人名精确匹配 | 从说话内容里找可能提到的人 | 只进候选池 |

模型输出必须带证据，不能只给结论。例如：

```json
{
  "kind": "lecture",
  "title": "滑铁卢大学来访",
  "start": "2026-10-16T15:00:00+08:00",
  "speaker": "招生官",
  "field": "升学",
  "confidence": 0.72,
  "evidence": "消息 123456：10月16日下午3点，滑铁卢大学招生官来访",
  "reason": "时间、讲者、主题都在同一张卡片里"
}
```

模型调用失败、超时或输出不合格式时，不影响转写：降级为规则候选 + 手动填写。模型也不能直接写 GBrain，只能填这张确认卡。

#### 日程匹配规则

1. 用录制开始/结束时间与日程做重叠匹配，前后各留 10–15 分钟缓冲。
2. 同一天但没有时间重叠：只进候选，不自动选。
3. 同一时间多个日程：按“有其他人参加 > 组织者不是自己 > 标题匹配”排序，仍让用户选。
4. 循环日程按实例去重；全天日程只提供标题/日期，不提供具体时间。
5. `status=cancelled` 的日程排除。
6. 标题为空或叫“新建日程”的，降级为候选，不能直接当会议标题。

#### 参会人规则

- `responseStatus=declined`：排除。
- `responseStatus=tentative`：标“待定”，默认不勾。
- `optional=true`：标“可选”，默认不勾。
- `self=true`：不写进参会人名单。
- 只有自己被邀请的个人时间块（如“英语督导”“周末计划”“期中考试”）：只作为主题提示，不当作会议，也不把“只有我”当成出席名单。
- 组织者不是自己、且有多人参与：高置信度会议。
- 外部参会人可能没有 `userId`，只能按 `displayName` 匹配；重名进候选池。

#### 用户确认，而不是自动定稿

录音停止或文件选好后，展示一张“会议信息确认”卡片。参会人不要用逗号分隔的文本框，改成勾选列表：

- 标题：默认带出日程标题，可直接改；日程标题是“新建日程”或空时，留空让用户填。
- 时间：日期/时间选择器，预填日程起止时间。
- 参会人：按状态分组，每行一个勾选框：
  - 已接受：默认勾选
  - 待定：默认不勾
  - 可选：默认不勾
  - 已拒绝：不显示，或折叠到“已拒绝”里
- 每行显示：姓名、部门/角色（人物库有就显示）、来源标签“日程”。
- “添加其他人”：打开人物库搜索，输入名字过滤，点选加入；不要要求用户手打“张三, 李四”。
- 找不到的人：先不写。只允许从人物库勾选/搜索，不提供“临时名字”或自由文本；确实需要新人物时，给一个“新建人物”入口，建完回到卡片勾选，不在会议卡里直接造临时名字。外部讲者也走这个入口。
- “不是这个日程”：清空日程建议，回到手动选择。
- 底部显示“将写入：标题 · 参会人 N 人”，点“确认并开始转写”。

字段名已确认（2026-12-11）：

- 字段名用“参会人（可修改）”。
- 下面小字：“已根据日程邀请预填；没来的人请取消勾选。”
- 不把列表叫“出席人”，因为日程只证明被邀请，不证明实际到场。

确认后的名单要“锁定”：

- 后续 linker 只能补候选，不能把用户删掉的人再加回来。
- 已实现：`MeetingJob.attendeesConfirmed` + `confirmedAttendees`；会议页写 `attendees_confirmed: true`，`Meeting` 同步索引；`applyExactLinks` 对锁定会议跳过自动 merge，只保留 `EntitySuggestion` 候选。
- 转录里新出现的人，进候选池，不静默写进会议页。

#### 与现有流程的接点

| 场景 | 接点 | 做法 |
|---|---|---|
| 现场录音 | `MeetingRecorder` 的 `phase === 'preview'` | 用真实录制开始时间查日程，预填科目/参会人 |
| 普通上传 | `MeetingUploader` 选完文件后 | 用文件 mtime 查日程；mtime 不可靠时让用户改日期 |
| 流式上传 | 已有 `awaiting-confirmation` | 在这里展示日程卡片，确认后再 `enqueue:true` |
| 非流式上传 | 目前 complete 后直接入队 | 先做“上传前预填”，改动最小；以后再加统一确认页 |

#### 负面与边界

- 日历里的“被邀请人”不等于“实际出席”。界面字段定为“参会人（可修改）”，不能把“被邀请”说成“实际到场”，并要允许取消勾选没来的人。
- 上传文件的 mtime 只是近似值；旧文件、转存文件可能完全对不上，必须允许手动改日期。
- 日程可能改期或取消；以录制时间点的最新状态为准。
- 只查自己的日历，不查别人的 free/busy；参会人姓名只用于本次会议。
- 日历查询失败不能阻塞转写，降级为手动填写。
- 不要把“只有我”的个人块、考试提醒、周末计划当成会议。

#### 实施顺序

1. 先做日程硬匹配 + 预填 UI（录音预览、上传表单）：时间重叠、状态过滤、人物库勾选，纯规则。
2. 加确认锁定，防止 linker 回加。
3. 日程有多个候选、标题含糊时，接模型做排序和“哪个更像本次录制”的判断；模型只给候选和理由。
4. 再做群里的讲座候选：规则先按时间、群、关键词收窄，模型判断是不是讲座并抽取时间/主题/讲者/方向，文本优先，图片后置。
5. 最后才考虑从转录里补出席人，且只进候选池。

#### 2026-12-11 第一版实现（规则版）

已落地：

- `GET /api/meetings/calendar-context`：按录制时间读钉钉日程，返回排序后的候选；`cancelled` 排除、个人时间块降级、全天日程降级。录制时间距离日程窗口 30 分钟内（`MEETING_CALENDAR_NEAR_MINUTES` 可调）算 `near`，可以自动匹配——实际使用中录音常常晚于会议开始/结束才按下录音；更远的同日日程只进候选、不自动选中。
- `GET/POST /api/meetings/people`：人物库搜索；新建人物走 `people/<slug>.md` 最小 stub，不在会议卡里造临时名字。
- `components/meetings/CalendarContextCard.js`：日程候选、参会人勾选、人物库搜索、新建人物、`不是这个日程`、`应用参会人`；默认只勾“已接受且非可选”，`self` 不显示，未知人物禁勾并给“新建”。
- `MeetingRecorder` / `MeetingUploader` 已接入；录音用真实 `startedAt`，上传用最早文件 mtime。确认状态显式传递，空名单也锁定。
- `MeetingJob` 增加 `attendeesConfirmed` + `confirmedAttendees`；确认后 `buildMeetingContext` / `runPass4Assemble` 以确认名单为准，空的确认名单也锁定，不会被转录分析回加。
- 会议页 frontmatter 写 `attendees_confirmed: true`，`Meeting` 同步索引；`applyExactLinks` 对锁定会议跳过自动 merge，linker 只能留候选，不能把取消勾选的人加回来。
- `resolveEntityName` 现在会把人物页 `title` 当作别名，`李四cicy → li-si`、`Bob 陈六 → chen-liu` 都能落到规范文件名。
- 日历查询失败返回 `degraded: true` + 空候选，不阻塞转写；已用真实日程验证“AI教练时间”和“导师面谈.Zhang San”。
- 控制台新增 `prefill` 槽位（会议纪要 → 日程预填排序）。规则先筛候选，模型只重排并写一句理由；未配置、超时或输出不合法都回退规则顺序。模型不会新增日程、改参会人或自动勾选。

尚未做（下一步）：

- 日程标题作为 `titleHint` 传给 Pass1；当前只展示，不覆盖转写生成的笔记标题。
- 上传前手动改日期；当前仍用文件 mtime，mtime 不可靠时还没有 UI 修正。
- 非流式上传的统一“转写前确认页”；当前是上传前预填。

#### 聊天公告回退（2026-12-13）

- `lib/meetings/chatSchedule.js`：当日历没有覆盖录制时间的日程时，用 `dws aisearch behavior --types im --time-range <日期>` 查当天聊天里的讲座/会议公告，按“日期 + 时间段 + 地点 + 标题”解析成候选；只接受带明确日期和起止时间的公告，且事件必须落在录制当天。
- 候选标记 `source: dingtalk_chat`，卡片显示“钉钉消息”，只带时间、主题、地点和公告发送人，不带参会人；参会人仍需日历或用户确认。
- 与日历候选一起按同一 30 分钟窗口排序，`MEETING_CHAT_SCHEDULE=0` 可关闭。
- 已验证：12-10 12:54 的 `Example School.m4a` 通过李四在单聊里发的公告匹配到 Guest Speaker 讲座《从“我”到“我们”》12:00–12:50 D410（距录制结束 5 分钟）。

#### 验收标准

- 和李四的 1:1 日程能带出“李四 + 我”，标题“AI教练时间”。
- 导师面谈能带出 Bob。
- 只有自己的“英语督导”不会生成假会议。
- 同一时间多个日程时能让人选，且默认不选错；模型排序要显示理由。
- 讲座候选能显示证据和置信度；低置信度不默认选中。
- 用户删掉的人不会被后续 pipeline 加回来。
- 日程查询或模型调用失败时仍能手动填并正常转写。

> 这条线修的是“以后”的会议，不替代 19 个历史会议页的一次性核对。历史页仍要按 13.2 的保守规则回填。

---

## 10. 连接模型：会议是枢纽

```text
钉钉消息/听记（时间 + 群）
        ↓
      会议页（时间 + 参与人 + 学科）
      ↗        ↘
  事件/纪要      课程总结
      ↘        ↙
        人物 / 学科
```

### 10.1 强证据

直接连：

1. `event.depth` 指向会议 → 事件连会议
2. 会议 `attendees` 能解析到人物 → 人物连会议（`attended`）
3. 钉钉听记时间 + 群名与消息归档同天同群 → 来源连会议

### 10.2 中证据

时间和主题同时对上才连：

- 同一天
- 时间在会议时间窗内
- 学科/课程名/参与人至少一项匹配

例如：

- 会议 `2026-11-03 - Memory Palace and Vocabulary Lesson`
- 课程 `S-Academic-English-1-I / 2026-11-03 - Memory Methods...`
- 同天，主题都是 memory / vocabulary，学科英语 → 连

### 10.3 弱证据

只进候选池：

- 只有同一天
- 只有同学科但没有时间
- 只有标题相似但没有参与人/群

### 10.4 连接类型

| 场景 | link_type |
|---|---|
| 人物参加某会议 | `attended` |
| 课程总结来自某会议 | `derived_from` |
| 来源页面来自某会议 | `sourced_from` |
| 事件提到人物 | `mentions` |
| 人物/课程/会议关联学科 | `relates_to` |

---

## 11. 自动化设计

这次的历史回填不能作为长期方案。后续所有规则必须自动化。

### 11.0 第一步：转录时就适配（已落地）

会议纪要不应等写完再靠 SQL 修字段。**在 `runPass4Assemble` 生成最终 Markdown 时，就把规范字段写进去**。

已改文件：

- `lib/meetingPipeline/taxonomy.js`：课程/学科/会议类型分类器
- `lib/meetingPipeline/passes.js`：最终 frontmatter 写入规范字段
- `lib/frontmatter.js`：读取时兼容小写 `attendees`，并读出 `meeting_kind` / `category`
- `services/dingtalk-minutes/importer.js`：钉钉听记导入时也写同样的规范字段
- `lib/meetingPipeline/taxonomy.test.js`：分类与组装测试

现在转录生成时就会写：

```yaml
type: lesson
category: 学科课程
subject: 数学
course: 荣誉预备微积分-G10-I
course_aliases:
  - 预备微积分
  - 荣誉预备微积分
  - 荣誉预备微积分1
taxonomy_version: 1
Subject: 荣誉预备微积分-G10-I   # 兼容旧读取
```

会议页会写：

```yaml
type: meeting
category: 其他
meeting_kind: 任务会议
attendees:
  - "[[Bob]]"
Attendees:
  - "[[Bob]]"   # 兼容旧读取
taxonomy_version: 1
```

关键点：

- `attendees` 写成小写，GBrain 原生 `attended` 边才会生效；大写 `Attendees` 保留兼容。
- 钉钉听记导入不经过录音流水线，也在 `buildNote` 里直接写 `category` / `meeting_kind` / 小写 `attendees`，避免绕开流程。
- `subject` 只给 `category=学科课程`；CCA、课后辅导、听力、班级事务不挂学科。
- `meeting_kind` 在生成时按课程、讲座关键词、项目/Action Items/决策推断。
- 未识别的课程不硬编学科，写 `category: 其他` + `needs_review: true`。
- 不改 Action Items 的规则：仍留在纪要内，不自动生成任务卡。

下一步才是：

1. 在本地 schema pack 声明 `attendees` / `who` / `subjects` / `meeting` 的 `frontmatter_links`。
2. 同步后自动跑 `gbrain extract links --source db --include-frontmatter`。
3. 历史 19 个会议页做一次规范化回填，作为迁移，不是长期方案。

### 11.1 三层结构

```text
规则表（taxonomy.yaml）
        ↓
入库前规范化（normalize）
        ↓
GBrain 原生抽取（frontmatter_links + by-mention）
```

### 11.2 规则表

配置化，不写死：

```yaml
subjects:
  math:
    title: 数学
    aliases: [预备微积分, 荣誉预备微积分, 荣誉预备微积分1, Honors Pre-Calculus]
  english:
    title: 英语
    aliases: [S-Academic-English-1-I, S Academic English 1 I, Academic English]

categories:
  english-win-time: CCA
  english-tutoring: 课后辅导
  english-listening: 其他

meeting_kinds:
  classroom: 课堂纪要
  lecture: 讲座
  task: 任务会议
  other: 其他
```

### 11.3 规范化层

所有新页面，无论来自钉钉、Hermes、云谷还是手写，先过规范化：

- `Attendees` → `attendees`
- `event.who` → 顶层 `who`
- `Subject` → `subject` + `subjects`
- 补齐 `meeting_kind`、`category`、`course`
- 人名、课程名解析成 slug

规范化后示例：

```yaml
type: meeting
meeting_kind: 课堂纪要
category: 学科课程
subject: 数学
subjects: [concepts/subject-math]
course: 荣誉预备微积分-G10-I
attendees: [people/zhang-dong, people/zhang-san]
```

```yaml
type: lesson
category: 学科课程
subject: 数学
subjects: [concepts/subject-math]
course: 荣誉预备微积分-G10-I
meeting: meetings/2026-11-03-memory-palace-and-vocabulary-lesson
```

```yaml
type: source
category: CCA
course: English Win time
subjects: []
```

### 11.4 GBrain 原生抽取

在本地 schema pack 的 `frontmatter_links` 中声明：

- `attendees` → `attended`
- `who` → `mentions`
- `subjects` → `relates_to`
- `lesson.meeting` → `derived_from`
- `source.meeting` → `sourced_from`

然后同步后只跑：

```bash
gbrain extract links --source db --include-frontmatter
gbrain extract links --source db --by-mention
```

关键发现：会议页现在用的是大写 `Attendees`，而 GBrain 原生只认小写 `attendees`，所以历史会议页没有自动生成 `attended` 边。规范化字段后即可自动生效。

### 11.5 触发时机

1. 每次 GBrain sync 后：增量抽链接
2. 每次 Hermes / 钉钉写入新页后：先规范化，再抽链接
3. 每天夜里：全量对账、补漏、修正低置信度匹配

全部加锁和幂等，重复跑不会重复建边。

### 11.6 治理

- 自动边标记来源：`auto-taxonomy`、`auto-meeting`、`auto-who`
- 带 `rule_version`，规则改了能重算
- 只删自己生成的边，绝不碰 `manual` 和人工确认的边
- 低置信度只进候选池，不直接上图
- WorkDash 只读展示，不负责写 GBrain

---

## 12. WorkDash Memory Graph 现状

已实现：

- `Exchange | Vault Browse | Vault Search | 记忆图谱`
- 三层：实体、事件、证据
- 默认视图：`全部记忆`，以 `people/zhang-san` 为中心，深度 1
- 完整图谱：忽略 focus/BFS/250 节点和边数上限
- 完整图谱按类型聚簇的 Canvas 布局
- 节点 >600 自动启用 Canvas
- 类型标签、缩放、平移、点击详情、双击聚焦
- `mentions` 按来源→目标聚合，显示“提及 ×N”
- 空类型结构边单独显示
- 界面中文

当前数据：

- 完整图谱：9104 节点 / 11904 连线
- 无截断
- 初始加载约 8 秒（节点数已明显增长，需重新实测）

相关文件：

- `components/files/FilesClient.js`
- `components/files/MemoryGraphBrowser.js`
- `app/api/gbrain/graph/route.js`
- `lib/gbrain/graph.js`
- `scripts/gbrain-memory-graph-view.sql`
- `docs/memory-graph-plan.md`

已知体验问题：

- 默认 1 跳看不到 2 跳外的事件
- 2 跳会撞 250 节点上限
- 完整图谱里事件只是小点，肉眼难找
- DB-only 页面没有明显标识
- Vault Search 对 DB-only 页会给出不存在的 `.md` 路径

---

## 13. 自动化落地顺序

1. 建 `taxonomy.yaml` / `link-rules.yaml`（第一步先内置在 `lib/meetingPipeline/taxonomy.js`）
2. 做规范化层：字段标准化 + slug 解析（转录时已落地：`runPass4Assemble`）
3. 更新本地 schema pack 的 `frontmatter_links`
4. 历史数据跑一次全量回填
5. 挂到 sync / ingest 后面
6. 加每日对账
7. WorkDash 增加“仅数据库页”只读预览
8. WorkDash 展示“自动连接 / 待确认”
9. 评估是否开启 `link_resolution.global_basename`
10. 评估是否把 `vault` 设为 federated

### 13.1 下一步详细执行方案（待执行）

> 2026-12-11 复核：方向对，但下面这份原方案有 4 个会直接卡住的硬问题。先看 13.2 的修正版，再执行。

目标：**会议纪要写完后，GBrain 在同步时自动把 `attendees`、`subjects`、`who`、`lesson_meeting` 变成正式关系边，不再手工跑 SQL。**

分五步，前四步是这一轮，第五步是匹配逻辑。

#### 第一步：打开自动 frontmatter 抽取

```bash
gbrain config set autopilot.incremental_extract_include_frontmatter true
gbrain config get autopilot.incremental_extract_include_frontmatter
```

作用：

- `gbrain sync` 的增量抽取会带上 frontmatter
- `extract --stale`、`maintain`、autopilot 的 extract 阶段也会遵守这个开关
- 不需要每次记着加 `--include-frontmatter`

注意：

- 显式命令行 `--include-frontmatter` 仍然优先。
- 这是数据库级配置，不是单个 source 的配置。
- 改完让常驻的 `serve` / autopilot 重新加载配置。

#### 第二步：扩展本地 schema pack

文件：

`$HOME/.gbrain/schema-packs/gbrain-local/pack.yaml`

增加：

```yaml
frontmatter_links:
  # event.who 现在是嵌套字段；规范化后提升为顶层 who
  - page_type: event
    fields: [who]
    link_type: mentions

  # 课程总结 -> 会议
  - page_type: lesson
    fields: [lesson_meeting]
    link_type: derived_from

  # 钉钉/录音来源 -> 会议
  - page_type: source
    fields: [source_meeting]
    link_type: sourced_from

  # 任意页面 -> 学科概念页
  - fields: [subjects]
    link_type: relates_to
```

为什么字段名不直接都用 `meeting`：

- GBrain 的 `frontmatter_links` 合并时按字段名去重
- `lesson` 和 `source` 如果都叫 `meeting`，只有一个会生效
- 所以用 `lesson_meeting` / `source_meeting` 两个明确字段

`attendees` 不用在这里重复声明，`gbrain-base-v2` 已经有：

```yaml
- fields: [attendees]
  page_type: meeting
  type: attended
  direction: incoming
```

验证：

```bash
gbrain schema lint --with-db
gbrain schema active
```

#### 第三步：建学科概念页，写 `subjects`

先建 9 个学科页，例如：

```yaml
---
type: concept
title: 数学
aliases:
  - 预备微积分
  - 荣誉预备微积分
  - 荣誉预备微积分1
tags:
  - type/concept
  - subject/math
---
```

对应 slug：

- `concepts/subject-math`
- `concepts/subject-english`
- `concepts/subject-physics`
- `concepts/subject-chinese`
- `concepts/subject-global-understanding`
- `concepts/subject-ai-modeling`
- `concepts/subject-software-engineering`
- `concepts/subject-design`
- `concepts/subject-pe`

然后在 `runPass4Assemble` 里，学术课程额外写：

```yaml
subject: 数学
subjects:
  - concepts/subject-math
```

`subject` 给人看，`subjects` 给 GBrain 建边。CCA、课后辅导、听力、班级事务不写 `subjects`。

#### 第四步：历史回填

新增一次性脚本：

`scripts/gbrain-taxonomy-backfill.mjs`

支持：

```bash
node scripts/gbrain-taxonomy-backfill.mjs --dry-run
node scripts/gbrain-taxonomy-backfill.mjs --apply
```

处理范围：

- `meetings/`
- `meetings/dingtalk/`
- `Class Summary/`

会议页补：

```yaml
category: 其他
meeting_kind: 任务会议
attendees:
  - "[[Bob]]"
taxonomy_version: 1
```

课程页补：

```yaml
category: 学科课程
subject: 数学
course: 荣誉预备微积分-G10-I
course_aliases:
  - 预备微积分
  - 荣誉预备微积分
  - 荣誉预备微积分1
subjects:
  - concepts/subject-math
taxonomy_version: 1
```

规则：

- 只添加/补齐字段，不删除正文和旧字段
- 未识别课程写 `needs_review: true`，不硬编学科
- 先 dry-run，输出每个文件的变更
- 执行前备份 vault
- 不碰 `conversations` 的 DB-only 页面

回填后：

```bash
gbrain sync --source vault
gbrain extract links --source db --include-frontmatter --source-id vault
```

#### 第五步：课程总结 → 会议匹配

这一步不是字段规范化，而是内容匹配。

只写 `lesson_meeting`，不直接写边；GBrain 再按 pack 自动生成 `derived_from`。

匹配规则：

| 证据 | 处理 |
|---|---|
| 同一天 + 同课程 + 会议时间在课程时间窗内 | 直接写 `lesson_meeting` |
| 同一天 + 同学科 + 参会人/标题明显对应 | 写 `lesson_meeting`，标 `confidence: medium` |
| 只有同一天 | 不写，进候选池 |
| 只有同学科 | 不写，进候选池 |
| 只有标题相似 | 不写，进候选池 |

输出到 `lesson_meeting` 的值必须是完整 slug，例如：

```yaml
lesson_meeting: meetings/2026-11-03-memory-palace-and-vocabulary-lesson
```

#### 验收标准

1. 新会议纪要写入后，一次 sync 内出现 `attended` 边。
2. `links.origin_field = 'attendees'`、`link_source = 'frontmatter'` 有记录。
3. 19 个历史会议页中，有明确 Attendees 的都连到人物。
4. 31 个 lesson 页都有 `category` / `course`；27 个学科课程有 `subject`，4 个升学指导没有。
5. `category=CCA`、`课后辅导`、`其他` 的页面没有 `subject`。
6. WorkDash 图谱能看到学科节点。
7. 全流程不需要手工 SQL。

### 13.2 2026-12-11 复核：正面、负面与修正版

#### 结论

方向是对的：**转录时写规范字段 + GBrain 原生 frontmatter 抽取**，比一次性 SQL 回填正确得多。

但不能按 13.1 原样执行。下面 4 个问题会让“自动连接”看起来做了、实际不生效，或者产生错边。

#### 正面

1. 已找到真正的断点：会议页用大写 `Attendees`，而原生抽取读小写 `attendees`；这比继续补 SQL 更接近根因。
2. 转录时写入已经落地：`runPass4Assemble` 和钉钉听记导入都会写 `category`、`meeting_kind`、小写 `attendees`，新数据不会再绕开规则。
3. `autopilot.incremental_extract_include_frontmatter` 是真实配置项；`gbrain sync` 的小增量内联抽取会读它，所以一次会议写入触发 sync 时，确实可以自动带 frontmatter 抽取。
4. 历史范围小：19 个会议、31 个 lesson，适合 dry-run + 一次性迁移，不碰 DB-only 页面。
5. 用 `lesson_meeting` / `source_meeting` 两个不同字段名是合理的；但理由不是“合并会按字段名冲突”，而是抽取器会按字段名全局去重（见下面第 3 条）。
6. 学科页 + `course_aliases` 能把“预备微积分 / 荣誉预备微积分 / 荣誉预备微积分1”这类叫法收敛到一个学科，不会每个叫法长一个节点。
7. WorkDash 只读展示，避免双写，方向正确。

#### 负面：4 个硬问题

**1）`frontmatter_links` 的 `page_type` 是必填，不能写“任意页面”**

- `manifest-v1.ts` 的 `FrontmatterLinkSchema` 要求 `page_type: z.string()`，不是可选项。
- 原方案里的：

```yaml
- fields: [subjects]
  link_type: relates_to
```

  会直接过不了 schema 校验。
- 修正：只给真正有 `subjects` 的 page type 写规则，例如 `page_type: lesson`。如果以后 `source` 也要，必须用 `source_subjects` 这种独立字段，或单独写 `page_type: source`。

**2）抽取器不是按 `page_type` 区分，而是按字段名全局去重**

- `extractFrontmatterLinks` 里的 `seenFields` 是全局 Set：第一个 `subjects` 规则处理完，后面同名字段（即使 `page_type` 不同）会被跳过。
- 所以“给 lesson、meeting、source 各写一条 `subjects` 规则”并不可行，只有第一条会生效。
- 修正：不同来源用不同字段名，例如 `lesson_subjects`、`source_subjects`；或者第一阶段只让 lesson 有 `subjects`。
- 补充：`frontmatter_links` 的合并 key 实际是 `page_type + link_type`，不是字段名；原方案对“合并按字段名去重”的解释不准确。真正需要担心的是上面的 `seenFields`。

**3）`gbrain-base-v2` 并没有 `frontmatter_links`，`attendees` 也不是它给的**

- 当前 active pack 的 `frontmatter_links` 是空数组；`gbrain-base-v2` 是 standalone，没有继承 `gbrain-base` 的那份映射。
- `attendees` 现在还能工作，是因为代码里内置了 `FRONTMATTER_LINK_MAP`，不是因为 base-v2。
- 修正：不要依赖“base 已经有”。要么明确在本地 pack 里加 `attendees → attended`，要么在文档里写清楚“靠内置映射”。建议显式加，后续可审计。

**4）`who` 现在完全没有顶层字段，规则会空转**

- 1203 个 event 里，顶层 `who` 是 0 个；`who` 都在 `frontmatter.event.who` 里。
- 这些 event 绝大多数是 DB-only（conversations source），没有 md 文件可回填。
- `event.who` 的值还很杂：`hermes`、`user`、`assistant`、`students`、`teacher`、`instructor`、`parent`、`主办方`、`第一组` 等，不是干净的人名。
- 所以：
  - 只加 `page_type: event, fields: [who]`，历史数据不会有任何边；
  - 直接 hoist 原始值，会把系统账号、角色名、组名当人物，产生脏边；
  - 不带 `people/` 前缀时，裸中文名也不一定能解析（`global_basename` 还是关的）。
- 修正：`who` 先不做历史回填。要么让事件生成器以后直接写 `who: [people/xxx]`，要么单独做一次受控的 DB 迁移，只保留能精确匹配人物标题/别名、且排除系统角色的值。

#### 负面：会影响验收的数据问题

1. **19 个会议里只有 7 个有非空 `Attendees`，13 个是空的。** 回填最多只能让这 7 个连人，不会让 19 个都连上。
2. **9 个参会人名里有 2 个会解析失败。** `张三（Zhang San）` 既不是标题也不是现有别名；`resolveAttendance` 只做精确标题/别名匹配，不做模糊匹配。要么加别名，要么在回填时写成 `people/zhang-san`。
3. **31 个 lesson 不是都该有 `subject`。** 其中 4 个 `未来规划-I` 属于 `升学指导`，应该有 `category`、没有 `subject`。原验收标准“31 个都有 subject”是错的。
4. **9 个学科页当前只有 4 个有真实课程。** 英语、AI建模、数学、未来规划之外的 5 个（物理、语文、全球理解、软件工程、设计、体育里的一部分）会先成为孤立节点；可以接受，但要知道图谱里会出现空学科点。
5. **课程总结→会议的时间窗匹配，数据不够。** 16 个 lesson 没有 `Date`；会议页只有日期，没有开始/结束时间；只有钉钉听记的 `Date` 带时间戳。原规则“同一天 + 同课程 + 会议时间在课程时间窗内”对大多数页面无法执行。
6. **会议页基本没有 `course`。** 12 个会议 `Subject` 为空，只有 1 个有明确课程。用“同课程”匹配会大面积落空，应把标题、参会人、日期一起用，弱证据只进候选池。
7. **会议回填不能一律写 `category: 其他`。** 例如 `2026-11-27-english-vocabulary-and-grammar-lesson` 已有 `Subject: S-Academic-English-1-I`；`2026-12-03 ... 荣誉全球理解研究` 标题也明显是学科课程。应调用分类器或至少保留/推断已有学科信息，不确定的才写 `其他 + needs_review`。
8. **同步内联抽取有 100 页上限。** 一次回填 51 个文件通常没事，但大批量导入会跳过内联抽取，只排队等 stale sweep；`autopilot` 当前并未安装。不要把“一次 sync 一定出边”当成所有场景的保证。
9. **普通 `gbrain extract links --source db` 不读这个配置。** 它默认 `includeFrontmatter=false`，必须显式加 `--include-frontmatter`；只有 sync 内联、`extract --stale`、cycle 走配置解析。
10. **当前数据基线已经变了。** 文档里的 6598 页 / 9251 边是旧值；现在是 9104 页 / 11904 边，DB-only 3555 页。验收和性能评估要按新基线重跑。
11. **会议页有重复边风险。** `links` 唯一键包含 `link_source`，body 的 `markdown` 边和 frontmatter 的 `frontmatter` 边可以同时存在；如果 body 也识别了参会人，图谱里可能出现两条相同关系。回填后要按 `(from, to, link_type)` 查重。**已解决：** body `## Attendees` 改为纯文本，只保留 frontmatter 一条边。
12. **`concepts/` 不是 `concept` 的声明路径。** v2 的 concept 前缀是 `wiki/concepts/`；学科页如果放 `concepts/`，必须显式写 `type: concept`，否则可能被当成 `note`。

#### 修正版执行顺序

> 2026-12-11 已执行第 1–4 步：`gbrain-local@0.2.0` 加 4 条 `frontmatter_links`；`runPass4Assemble` 给学科课程写 `subjects`；已建英语、AI建模、数学 3 个学科页；`scripts/gbrain-taxonomy-backfill.mjs` 已回填 31 个 lesson 和 19 个会议页；`autopilot.incremental_extract_include_frontmatter` 已设为 `true`。

**第 1 步：先修 schema pack，别急着跑数据**

建议最小规则集：

```yaml
frontmatter_links:
  - page_type: meeting
    fields: [attendees]
    link_type: attended

  - page_type: lesson
    fields: [lesson_meeting]
    link_type: derived_from

  - page_type: lesson
    fields: [subjects]
    link_type: relates_to

  - page_type: source
    fields: [source_meeting]
    link_type: sourced_from
```

说明：

- `attendees` 显式加，虽然内置映射也能用。
- `subjects` 先只给 lesson；不要写无 `page_type` 的规则。
- `who` 先不放进来，等事件生成器能写 `people/...` 再加。
- 如果以后 source 也要学科，用 `source_subjects`，不要复用 `subjects`。

**第 2 步：只做 lesson 的学科字段**

- 在 `runPass4Assemble` 里给 `category=学科课程` 的 lesson 写 `subjects: [concepts/subject-xxx]`。
- CCA、课后辅导、听力、班级事务、升学指导不写 `subjects`。
- 先建 3 个当前真的用得到的学科页（英语、AI建模、数学）；其余 6 个等有课再建，避免空节点。
- 学科页放 `concepts/` 时显式写 `type: concept`。

**第 3 步：历史回填要“分类”，不要“一律其他”**

- 会议页：保留已有 `Subject`；用标题/课程名推断 `category`；推断不了才 `其他 + needs_review`。
- lesson 页：用 `classifyCourse` 写 `category`、`subject`、`course`、`course_aliases`；`未来规划-I` 写 `升学指导`，不写 `subject`。
- 参会人：`张三（Zhang San）` 已加入 `people/zhang-san.md` 的 `aliases`；回填保留历史 `Attendees`，只补小写 `attendees`。
- 回填范围是 19 个真实会议页，不含 `yungu/...` 那个 media 形态的 meeting 页；先 dry-run 输出每个文件的变更和预计边数。
- **body `## Attendees` 不再写 wikilink。** 它现在只放人类可读的纯文本名字；否则一个无法解析的 body `[[名字]]` 会让整页 attendance 不完整，反而跳过可解析的 frontmatter 边，并与 frontmatter 生成重复的 `attended` 边。`patchAttendeesSection`、会议 pipeline 和钉钉听记 importer 已统一改为纯文本。
- 回填脚本是幂等的：`node scripts/gbrain-taxonomy-backfill.mjs --dry-run`、`--apply`、`--check`；`--check` 发现漂移时返回 1，可直接挂到每日对账。

**第 4 步：抽取和验收**

回填后显式跑：

```bash
gbrain extract links --source db --include-frontmatter --source-id vault
```

不要只跑 `gbrain extract links --source db`。

验收改成：

1. 7 个有 `Attendees` 的会议页里，9 条可解析人名边全部出现（`张三（Zhang San）` 已补别名；两页各有 2 人）。
2. `links.origin_field='attendees'`、`link_source='frontmatter'` 有记录。
3. 31 个 lesson 都有 `category`；27 个学科课程有 `subject`/`course`；4 个 `未来规划-I` 是 `升学指导` 且没有 `subject`。
4. CCA、课后辅导、听力、班级事务、升学指导没有 `subject`。
5. 没有重复的 `(from, to, link_type)` 边。
6. 不要求“19 个会议全连人”，只要求“有明确参会人的会议都连上”。

2026-12-11 实际验收结果：

- `links.origin_field='attendees'`：9 条，全部 `link_source='frontmatter'`，无重复。
- `links.origin_field='subjects'`：27 条，英语 19、AI建模 5、数学 3；4 个升学指导 lesson 无 `subjects`。
- 31 个 lesson 全部有 `category`；27 个学科课程有 `subject`/`course`；4 个升学指导无 `subject`。
- 6 个会议页因标题只能推断到“学科课程”、无法可靠确定具体学科，写 `needs_review: true`；不强行补 `subject`。
- 4 个真实会议页的 body `## Attendees` 已从 wikilink 改为纯文本；重新抽取后没有“unresolved attendance”跳过。

**第 5 步：匹配先做保守版**

- 有 `Date` + 同课程/同学科 + 标题或参会人明显对应：写 `lesson_meeting`。
- 只有日期相同：不写，进候选池。
- 只有学科相同：不写，进候选池。
- 没有 `Date` 的 lesson 不参与自动匹配。
- 时间窗只对钉钉听记这类带时间戳的页面启用。

**第 6 步：长期自动化，而不是一次性回填**

- 写入侧：`runPass4Assemble` 和 `services/dingtalk-minutes/importer.js` 在生成笔记时就写 `category` / `subject` / `course` / `subjects` / `attendees` / `meeting_kind` / `taxonomy_version`。
- 触发侧：WorkDash 写 vault 后调用 `triggerGbrainSync`，hook 执行 `gbrain sync`；`autopilot.incremental_extract_include_frontmatter=true` 让 sync 内联抽取自动带 frontmatter。实测改完 5 个会议页后，未加 `--include-frontmatter` 的 `gbrain sync` 日志已出现 `Links: 5 created`。
- 兜底侧：`npm run gbrain:taxonomy:check` / `node scripts/gbrain-taxonomy-backfill.mjs --check` 是幂等的漂移检查，发现旧页/绕过 pipeline 的导入未规范化时返回 1；需要修复时跑 `--apply`。可选的每日对账 unit 见 `deploy/systemd/gbrain-taxonomy-backfill.service.example` 与 `.timer.example`。
- 边方向：body `## Attendees` 只保留纯文本；frontmatter 小写 `attendees` 是唯一的 `attended` 边来源，避免 body/frontmatter 双写和 attendance 阻塞。
- 验收不能只看“配置开了”：要查 `links.origin_field`、`link_source`，并按 `(from, to, link_type)` 查重。

#### 并行线：会前日程预填（不阻塞 13.2）

日程预填修的是“以后”的会议，不参与这次 schema pack / lesson 回填，可以并行做：

1. `dws calendar` 时间匹配 + 录音预览/上传表单预填。
2. 加确认锁定，防止 linker 回加用户删掉的人。
3. 再做群里的讲座候选（文本优先，图片后置）。

红线：日历里的“被邀请人”不是“实际出席”；用户确认后的名单不能被后续 pipeline 静默覆盖。

#### 一句话总结

**这套方案的正确内核是“规范化字段 + 原生抽取”，但原 13.1 把“字段声明、抽取去重、`who` 数据形态、历史数据可用性”想得太理想。先把 schema pack 和 lesson 这条线跑通，再碰 `who` 和会议匹配；否则会得到“配置开了、边没出来”的假成功。**

---

## 14. 待确认问题

1. `王六` 是否就是 `王五 Iris Wu`。
2. `高雨琪`、`王雨辰`、`于煊怡`、`韩煦`、`朱驭临`、`单奕潇` 的准确班级。
3. `荣誉预备微积分1` 是同一门课的别名，还是另一个层级课程。
4. 会议四分类的最终名单是否按初步分类执行。
5. Markdown 末尾的 `## Links` 是否移除；移除后 `gbrain sync` 是否重新写回。
6. 是否把 `vault` 设为 federated。
7. 是否开启 `link_resolution.global_basename`。当前**未开启**；会议 body 已改纯文本，不依赖它。
8. 是否保留 `event-who` 这批兼容回填，还是等自动化规则上线后重算。
9. 是否先只做 lesson 的 `subjects`，把 `who` 和会议匹配延后。
10. ~~是否把 `张三（Zhang San）` 加成 `people/zhang-san` 的别名~~ 已执行。
11. ~~是否只建 3 个当前有课的学科页，另外 6 个等有课再建~~ 已执行（英语、AI建模、数学）。
12. 3 个 `company` 页（DeepSeek、钉钉、云谷学校）是否删除或改成 `project`/`concept`。
13. 本地提交尚未推送到远端。
14. 日程预填的确认页放在“上传前”还是“上传后、转写前”；后者更符合“转写前可调整”，但需要给非流式上传补确认状态。
15. 是否为 `MeetingJob` 新增 `preflightJson` / `attendeesConfirmed`，还是复用 `participantsText` 加一个锁定标记。
16. 群里的讲座候选先只做文本卡片，还是这轮就上图片 OCR/vision。

---

## 15. 相关命令与文件

### 15.1 已执行的关键命令

```bash
gbrain config set link_resolution.cross_source true

gbrain extract links --by-mention \
  --source db \
  --source-id conversations \
  --json

# 2026-12-11 13.2
gbrain config set autopilot.incremental_extract_include_frontmatter true
gbrain config get autopilot.incremental_extract_include_frontmatter

node scripts/gbrain-taxonomy-backfill.mjs --dry-run
node scripts/gbrain-taxonomy-backfill.mjs --apply
node scripts/gbrain-taxonomy-backfill.mjs --check

gbrain sync --source vault --no-pull
gbrain extract links --source db --include-frontmatter --source-id vault
```

`event-who` 回填使用受控 SQL，仅匹配人物页标题或别名，带 `origin_field`。

### 15.2 关键文件

- `docs/memory-graph-plan.md`
- `docs/gbrain-linking-design.md`
- `lib/meetingPipeline/taxonomy.js`
- `lib/meetingPipeline/taxonomy.test.js`
- `lib/meetingPipeline/passes.js`
- `lib/frontmatter.js`
- `lib/syncWorker.js`
- `services/dingtalk-minutes/importer.js`
- `scripts/gbrain-taxonomy-backfill.mjs`
- `scripts/gbrain-memory-graph-view.sql`
- `lib/gbrain/graph.js`
- `app/api/gbrain/graph/route.js`
- `components/files/MemoryGraphBrowser.js`
- `components/files/FilesClient.js`
- `$HOME/.gbrain/schema-packs/gbrain-local/pack.yaml`
- `$HOME/brain/life/events/`
- `$HOME/brain/meetings/`
- `$HOME/brain/Class Summary/`

### 15.3 当前数据库连接

- 容器：`gbrain-postgres`
- 数据库：`postgres`
- 只读视图：`public.memory_graph_edges`
- WorkDash 使用 `workdash_ro` 只读访问

---

## 16. 一句话总结

这次修的是“李四事件连不上人物”的一个点；真正要做的是：

> **把学科、课程、会议类型、人物、事件、来源都规范化，然后用会议和学科做枢纽，让 GBrain 在每次同步后自动建链接。**

---

## 17. 纪要正文结构（2026-12 重整）

转写正文由 `lib/meetingPipeline/noteStructure.js` 确定性拼装，LLM 只负责填内容；章节顺序、空节删除、重复标题合并都在渲染层完成。

**会议纪要**：`一句话结论`（blockquote）→ `会议目标` → `结论` → `行动项` → `分歧与未决` → `待核实` → `讨论详情` → `参会人` → `Transcript`。

**课程纪要**：`本课一句话`（blockquote）→ `本课定位` → `知识地图` → `逐概念详解` → `公式与方法` → `考点与老师强调` → `待深挖` → `Transcript`。作业不写进课程纪要：作业与截止时间以云谷（task.yungu.org）为准，模型即使输出 `## 作业` 也会在渲染时整节丢弃，frontmatter 不再写 `Action Items`。

约束：

- 每条信息只有一个权威归属（结论 / 行动项 / 讨论详情 / 转写），不在多处复述。
- 空章节直接删除，不写 `None` / `- TBD`。
- 章节标题语言跟随纪要语言：中文纪要输出中文章节名，英文纪要输出英文章节名（`Meeting Goal` / `Decisions` / `Knowledge Map` 等）；`noteStructure.js` 负责本地化。
- 英文旧标题（`Meeting Context & Purpose`、`Lecture Overview` 等）通过别名表映射到新章节，历史笔记与旧 contract 不会丢内容。
- body 参会人章节改为 `## 参会人`；`lib/frontmatter.js` 的 `patchAttendeesSection` 同时接受 `## Attendees` 与 `## 参会人`，旧笔记不会被改写。`## Transcript` 保留英文锚点，因为 `frontmatter.js` 与 `recordingShareMetadata.js` 依赖它定位转写区。
- 英文课纪要不再重复输出 `## Course Summary`；`summary_zh` 存在时中文版为准，原文仅在显式传入 `originalSection` 时出现在 `## 原文摘要 (EN)`。

---

## 18. 日程信息进入会议纪要（2026-12 落地）

第 9.3 节设计的是「会前预填」；这一节记录实际落地的部分：**日程不只是预填参会人，还决定标题、并作为清洗/摘要的参考上下文**。

**标题优先链**（`lib/meetingPipeline/meetingCalendar.js`）：

```
用户手填标题（topicHint） > 匹配到的日程标题 > LLM 从转写提取的 topic > 文件名/日期兜底
```

- 日程来源有两处：上传/录音页 `CalendarContextCard` 的 `onApply` 返回 `{ title, attendees, event }`（用户确认过的那条），以及 pipeline 在 clean 之前用 `recordedAt` + ASR 时长自动匹配（`isAutoSelectable`，即 `contains/overlap/near` 且非 low、非个人时间块）。用户选中的事件落库后优先复用，不再重读日历。
- 标题清洗在 `cleanEventTitle()`：去 `会议：`/`【】` 一类装饰、去重复日期与时间区间、截断 60 字；`新建日程 / new event / untitled / 会议` 等占位标题直接视为不可用，回退到转写 topic。
- 课程（选了科目）默认沿用「日期 + topic」，只有用户手填标题才覆盖，避免日程标题把课程名带偏。

**上下文注入**：`calendarContextBlock()` 生成最多 4 行（标题、来源、时间、地点、日程参与者），只进 clean prompt、metadata prompt、summary/formatter prompt；不注入 assemble 渲染层。规则写死在 prompt 里：

- 日程是参考、转写是事实来源，冲突以转写为准；
- 日程参与者标注「仅提示，未确认」，**永远不自动进参会人**，参会人仍只来自人物库 + 用户确认；
- 不因日程标题推断结论或行动项。

**存储**：`MeetingJob.topicHint` / `calendarEventId` / `calendarEventJson`（migration `0017_meeting_calendar_event`）。事件 JSON 只保留 `id/summary/start/end/location/source/kind/confidence/timing/attendees(displayName)`，丢弃组织者邮箱等无关字段。纪要 frontmatter 追加只读的 `calendar_event_id` / `calendar_event_start` 便于事后核对。

**降级**：日历读取失败、无候选、置信度低、只有个人时间块 → 静默回退到转写 topic，不阻塞转写；同一套逻辑对重放（已存 `pass1Json`）同样生效，重放不会把旧的手工标题改回去。

---

## 19. 会议纪要的 token 成本（2026-12 实测与治理）

一场 1 小时会议的纪要在生产网关（`deepseek-v4.1-flash`）上实测 **97,592 token**：输入 17,233、输出 80,359。输出里约 80% 是模型的**隐藏思考 token**，不是纪要正文。

对照实验（同一段 5200 字课堂转写，走真实 `runPass1Clean` 分块路径）：

| | 思考开 | 思考关 |
|---|---|---|
| 输出字数 | 5182 | 5170 |
| 正文 n-gram 保真度（相对输入） | 96.6% | **99.6%** |
| 数字 / 英文术语保留 | 28 / 60 | 28 / 60 |
| 耗时 | 170s | 40s |
| completion token | 13,512 | **2,853** |
| 其中思考 token | 10,380 | 0 |

结论：**清洗、元数据、任务归一化这三类机械 pass 关掉思考后，更忠实、快 4 倍、省 79% 输出 token**。摘要相反 —— 同一份 9000 字转写的 A/B：思考开输出 4573 字、结论/行动项/讨论分节明显更完整；思考关只有 3137 字且更平。所以摘要**保留思考**。

落地方式：

- `MEETING_LLM_THINKING=off`（默认）→ 请求体带 `thinking: {type: "disabled"}`，作用于 clean / metadata / 任务归一化。`on` 一键回退。
- `MEETING_LLM_THINKING_SUMMARY=auto`（默认）→ 摘要保留模型默认思考；确认不需要时才置 `off`。
- 网关若不认 `thinking` 字段（400），自动去掉该字段重试一次，退化为原行为而不是让任务失败。
- 摘要分块 `max_tokens` 从 8000 提到 16000、合成从 16000 提到 24000。**这是质量修复**：旧上限被思考 token 吃满（日志里 completion 正好等于上限），正文被静默截断。上限只是天花板，不增加实际花费。
- `logUsage` 现在输出 `reasoning=… finish=…`，`finish=length` 会告警，截断不再静默。

`reasoning_effort: none|low|minimal` 在该网关上**不能**关闭思考（实测 `none` 反而更多），有效字段是 `thinking`。
