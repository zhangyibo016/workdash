# 超级助手（agent-max）接口逆向

> 来源：REA 受控浏览器场景实测（2026-11-09，SESSION 走 `~/.yungu/session.json`，
> 对 `ai.yungu.org` 同样有效）。前端 bundle：`https://assets.yungu.org/agent-max/3.7.8/assets/main.js`
> （入口），业务 chunk 懒加载。后端是 **LangGraph Server** 协议（响应里有
> `langgraph_step` / `langchain` 版本元数据）。

## 0. 鉴权

- 域名：`https://ai.yungu.org`，Cookie `SESSION=<sessionId>; cookie-language=cn`
  （与 task.yungu.org 共用同一 session）。
- 未登录跳 `https://login.yungu.org/cas/login?service=<当前页>`。
- 无 CSRF 头，全部接口 `credentials: include`。

## 1. 基址与读接口

基址：`https://ai.yungu.org/agent-max/api`

| 方法 | 路径 | 说明 / 返回 |
| --- | --- | --- |
| GET | `/capabilities` | `{canCreateAssistant:false,canCreateAiApplication:false,canCreateAiWorksheet:true}`（按身份变化） |
| GET | `/saas-proxy/task.yungu.org/api/currentUser` | 透传 task 域用户信封（同 task 域 currentUser，含 `userId/studentNo/grade/taskAiAgent` 等） |
| GET | `/assistants/{assistantId}` | 助手详情：`assistant_id/name/description/icon/prompt/student_usage_analysis_prompt/...`（prompt 是完整 system 提示词） |
| GET | `/assistants/available-models` | `[{modelName,modelEnName,modelCode,modelType:"CHAT",supportThinking,default}]`，实测：`qwen3.8-max`(默认)、`gemini-3.8-flash`、`deepseek-v4.1-flash`、`qwen3.8-flash` |
| GET | `/threads/{threadId}/state` | `{values:{current_intent, messages:[...]}}`。消息形如 `{content, additional_kwargs, response_metadata, type:"human"|"ai", id, tool_calls, usage_metadata}`；ai 消息的 `response_metadata.model_name` 是实际用的模型 |
| GET | `/threads/{threadId}/runs?limit=1&offset=0` | run 列表：`{run_id,thread_id,assistant_id,created_at,status:"success"|"idle"|...}` |
| POST | `/threads/search` | 请求 `{limit,offset,sort_by:"updated_at",sort_order:"desc",assistant_id}`；返回 thread 数组，`metadata` 里带 `assistant_id/task_id/name/nameFromMsgId`（thread 名是首条消息自动生成） |

## 2. 发消息（写接口，SSE 流式）

`POST /threads/{threadId}/runs/stream`，`Content-Type: application/json`，响应 `text/event-stream`。

实测请求体：

```json
{
  "assistant_id": "ec22296d-f219-499b-98ca-79242c0e694d",
  "input": { "messages": [ { "type": "human", "content": "..." } ] },
  "config": { "configurable": { "model_name": "deepseek-v4.1-flash", "enable_reasoning": false } },
  "stream_mode": "messages",
  "stream_resumable": true
}
```

- 新会话：先不带 thread（前端用 LangGraph 的 thread 自动创建路径），或先 `POST /threads`
  （LangGraph 标准创建，`metadata:{assistant_id, task_id}`）；实测已有会话直接在
  `chat/{threadId}?assistantId=...&task_id=...` 下走 `/runs/stream`。
- 响应 SSE 事件（`event:`/`data:` 两行一帧）：
  - `metadata` → `{run_id, attempt}`
  - `updates` → `{intent_determination:{current_intent:"normal"}}`（后端 LangGraph 有意图分支节点，
    路径 `__pregel_pull → normal_chat`）
  - `messages/metadata` → langchain 元数据（`ls_model_name/ls_provider:"openai"/thread_id/user_id/run_id`）
  - `messages/partial` → 增量 AI 消息块（`content` 增量、`response_metadata.model_provider`、
    reasoning token 用量在 `usage_metadata.output_token_details.reasoning`）
  - 结束后 thread `status` 回 `idle`，消息持久化进 `/state`。

## 3. 与 workdash 的接入映射

- 复用 `lib/yungu/client.js` 的 SESSION 读取；新增 host `ai.yungu.org`（同 cookie）。
- 读：`GET /agent-max/api/threads/{id}/state` 拉对话历史；`POST /agent-max/api/threads/search`
  按 `assistant_id`（即"智能体"）+ `task_id` 过滤会话列表。
- 写：`POST /agent-max/api/threads/{id}/runs/stream`，SSE 逐帧解析 `messages/partial`
  的 `content` 增量拼正文。注意该接口与 task 域不同：**响应是 SSE 流**（EventSource/fetch stream）。
- 前端组件参考：`app/yungu/messages`、`components/yungu/AssignmentChat.js` 已有的流式消息渲染可复用。

## 5. workdash 接入（已落地）

- MCP 工具组：`lib/mcp/tools/agentmax.js`（`yungu_agentmax_threads_search` /
  `yungu_agentmax_read_thread` / `yungu_agentmax_chat`），SSE 消费在服务端
  `lib/yungu/agentMax.js`，前端与 Hermes WS 协议无感知。
- 实测补齐了 §4 的两个盲区（2026-11-09）：
  - 零起点建 thread：`POST /agent-max/api/threads`，body
    `{metadata:{assistant_id, task_id}}`，响应直接就是 thread 对象（含 `thread_id`）。
  - `stream_mode:"messages"` 的 `messages/partial` 帧是**累积快照**而非增量：
    同一 message id 的每个后续帧都包含从头到当前的完整正文，必须按 id 取最新帧，
    直接拼接会得到指数级重复前缀。`agentmax_chat` 已按此处理。
- 坑：`/threads/search` 返回裸数组（不是 envelope），展开进
  `{httpStatus, ...data}` 会被打散成 `{0:…}`；thread 名在 `metadata.name`。

## 4. 观测边界（REA Evidence）

- 以上为受控回放（登录态受控注入）观察到的请求/响应体；Evidence ID
  `ev_REDACTED`（首次抓取，59 个事务）。
- `stream_mode` 只实测了 `"messages"`；`stream_resumable` 断点续播未实测。
- thread 创建（从零新建会话）未实测——当前抓取是已有 thread。
- `saas-proxy` 机制意味着 agent-max 后端能代理 task.yungu.org 接口，权限边界未穷举。
