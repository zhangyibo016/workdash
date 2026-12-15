/**
 * lib/yungu/agentMax.js — 超级助手（agent-max，ai.yungu.org）客户端。
 *
 * 接口逆向见 docs/yungu-agent-max-api.md：后端是 LangGraph Server 协议，
 * 共享 ~/.yungu/session.json 的 SESSION cookie（作用域 .yungu.org）。
 *
 * 与 lib/yungu/client.js 的 `call()` 的区别：发消息接口
 * `POST /threads/{id}/runs/stream` 的响应是 text/event-stream，不是 JSON
 * envelope —— 所以这里单独实现一个 SSE 帧解析器，超时也放宽（LLM 回答可能
 * 跑几十秒，45s 的 REQUEST_TIMEOUT_MS 不够）。
 */

import { YUNGU_DOMAINS } from './domains.js';
import { readSession, YunguError } from './client.js';

/** agent-max API 基址：ai 子域 + 固定前缀。 */
export const AGENT_MAX_BASE = `${YUNGU_DOMAINS.ai}/agent-max/api`;

/** 流式回答的整体预算；到点即断流并返回已收到的部分。 */
const STREAM_TIMEOUT_MS = 180_000;

/** 默认助手（task 页挂的那个「智能体」），来自 docs 的实测会话 URL。 */
export const DEFAULT_ASSISTANT_ID = 'ec22296d-f219-499b-98ca-79242c0e694d';

function cookieHeader(session) {
  return `SESSION=${session.sessionId}; cookie-language=cn`;
}

function requireSession() {
  // client.js 的 readSession 校验 ~/.yungu/session.json 的完整性，
  // session_expired 的判定（ifLogin/code 1000|9001）对 ai 域同样适用。
  return readSession();
}

/** 普通 JSON 接口（读 + LangGraph 标准写，如建 thread）。 */
async function agentMaxJson(pathname, { method = 'GET', query, body } = {}) {
  const session = requireSession();
  const url = new URL(AGENT_MAX_BASE.replace(/\/$/, '') + pathname);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const res = await fetch(url, {
      method,
      signal: controller.signal,
      headers: {
        cookie: cookieHeader(session),
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new YunguError('agent-max 返回了非 JSON 响应', {
        reason: 'parse_error',
        status: res.status,
        body: text.slice(0, 200),
      });
    }
    if (data?.ifLogin === false) {
      throw new YunguError('云谷会话已过期，请重新登录', { reason: 'session_expired' });
    }
    // body 原样保留（数组也保留数组）：LangGraph 的 search 返回裸数组，
    // 展开进结果对象会被打散成 {0:…, 1:…}。
    return { httpStatus: res.status, body: data };
  } catch (error) {
    if (error instanceof YunguError) throw error;
    if (error.name === 'AbortError') {
      throw new YunguError('agent-max 请求超时', { reason: 'timeout' });
    }
    throw new YunguError(`agent-max 请求失败：${error.message}`, { reason: 'network_error' });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 把 SSE 原始字节切成帧（`event:`/`data:` 两行一帧，空行分隔）。
 * 只做语法切分，不做协议解释 —— 调用方决定每个事件怎么消费。
 */
async function* sseFrames(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      yield buf.slice(0, idx);
      buf = buf.slice(idx + 2);
    }
  }
  const tail = buf.trim();
  if (tail) yield tail;
}

function parseFrame(frame) {
  let event = '';
  const dataLines = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (!event && !dataLines.length) return null;
  let data = null;
  const raw = dataLines.join('\n');
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw; // 非 JSON 的 data 行原样保留，别把错误静默吞掉
    }
  }
  return { event: event || 'message', data };
}

/** LangChain chunk 的 content：字符串直接用，分段数组拼 text。 */
function chunkText(chunk) {
  const content = chunk?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => part?.text ?? '').join('');
  }
  return '';
}

/**
 * 发一条消息并等流结束。
 *
 * @param {object} options
 * @param {string} options.threadId LangGraph thread id；空则先创建（assistant_id 必填）
 * @param {string} options.assistantId
 * @param {string} options.message
 * @param {string} [options.model] modelCode，如 deepseek-v4.1-flash（缺省用平台默认）
 * @param {string} [options.taskId] 业务侧 task_id，建新 thread 时写进 metadata
 * @param {boolean} [options.enableReasoning=false]
 * @returns {Promise<{threadId, runId, content, modelName, interrupted}>}
 *   `interrupted: true` 表示到超时预算时流还没完，content 是已收到的部分。
 */
export async function agentMaxChat({
  threadId,
  assistantId = DEFAULT_ASSISTANT_ID,
  message,
  model,
  taskId,
  enableReasoning = false,
} = {}) {
  if (!message || !String(message).trim()) {
    throw new YunguError('message 不能为空', { reason: 'bad_request' });
  }
  let thread = threadId ? String(threadId).trim() : '';
  if (!thread) {
    if (!assistantId) {
      throw new YunguError('没有 threadId 时必须给 assistantId', { reason: 'bad_request' });
    }
    // LangGraph 标准建 thread：文档 §2 的自动建路径，metadata 带业务键。
    const created = await agentMaxJson('/threads', {
      method: 'POST',
      body: { metadata: { assistant_id: assistantId, ...(taskId ? { task_id: taskId } : {}) } },
    });
    thread = created?.body?.thread_id;
    if (!thread) {
      throw new YunguError('agent-max 建 thread 失败：响应里没有 thread_id', {
        reason: 'parse_error',
        status: created?.httpStatus,
      });
    }
  }

  const session = requireSession();
  const url = new URL(
    `${AGENT_MAX_BASE.replace(/\/$/, '')}/threads/${encodeURIComponent(thread)}/runs/stream`,
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS);
  const runBody = {
    assistant_id: assistantId,
    input: { messages: [{ type: 'human', content: String(message) }] },
    config: { configurable: { enable_reasoning: Boolean(enableReasoning), ...(model ? { model_name: model } : {}) } },
    stream_mode: 'messages',
    stream_resumable: true,
  };

  let runId = null;
  let modelName = null;
  // messages/partial 的帧是**累积快照**：同一 message id 的每个后续帧都包含
  // 从头到当前的完整正文（实测 2026-11-09，见 docs/yungu-agent-max-api.md）。
  // 所以按 id 记最新一帧，而不是把帧拼起来 —— 拼起来会得到指数级的重复前缀。
  const latestById = new Map();
  const order = [];
  let interrupted = false;
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        cookie: cookieHeader(session),
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(runBody),
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new YunguError(`agent-max 流式接口返回 ${res.status}`, {
        reason: 'bad_response',
        status: res.status,
        body: text.slice(0, 200),
      });
    }
    for await (const frame of sseFrames(res)) {
      const parsed = parseFrame(frame);
      if (!parsed) continue;
      const { event, data } = parsed;
      if (event === 'metadata') {
        runId = data?.run_id ?? runId;
      } else if (event === 'messages/metadata') {
        // langchain 元数据：ls_model_name 是这次回答实际用的模型
        modelName = data?.['ls_model_name'] ?? modelName;
      } else if (event === 'messages/partial') {
        const chunks = Array.isArray(data) ? data : [data];
        for (const chunk of chunks) {
          const text = chunkText(chunk);
          const id = chunk?.id ?? '';
          if (text) {
            if (!latestById.has(id)) order.push(id);
            latestById.set(id, text);
          }
          if (!modelName && chunk?.response_metadata?.model_name) {
            modelName = chunk.response_metadata.model_name;
          }
        }
      } else if (event === 'error') {
        throw new YunguError(`agent-max 流式回答出错：${typeof data === 'string' ? data : JSON.stringify(data)}`, {
          reason: 'stream_error',
          threadId: thread,
          partial: order.map((id) => latestById.get(id) || '').join(''),
        });
      }
    }
  } catch (error) {
    if (error instanceof YunguError) throw error;
    if (error.name === 'AbortError') {
      // 到预算断流：把已收到的部分交回去，而不是整单失败。
      interrupted = true;
    } else {
      throw new YunguError(`agent-max 流式请求失败：${error.message}`, {
        reason: 'network_error',
        threadId: thread,
      });
    }
  } finally {
    clearTimeout(timer);
  }

  const content = order.map((id) => latestById.get(id) || '').join('');
  return { threadId: thread, runId, content, modelName, interrupted };
}

/** 会话列表：按助手（+可选 task_id）过滤，thread 名是首条消息自动生成的。 */
export async function agentMaxSearchThreads({ assistantId, taskId, limit = 20, offset = 0 } = {}) {
  const res = await agentMaxJson('/threads/search', {
    method: 'POST',
    body: {
      limit: Math.min(Math.max(Number(limit) || 20, 1), 100),
      offset: Math.max(Number(offset) || 0, 0),
      sort_by: 'updated_at',
      sort_order: 'desc',
      ...(assistantId ? { assistant_id: String(assistantId) } : {}),
    },
  });
  const threads = Array.isArray(res?.body) ? res.body : [];
  return threads
    .filter((t) => !taskId || t?.metadata?.task_id === String(taskId))
    .map((t) => ({
      threadId: t.thread_id,
      name: t?.metadata?.name ?? t?.name ?? null,
      status: t.status ?? null,
      updatedAt: t.updated_at ?? null,
      assistantId: t.metadata?.assistant_id ?? null,
      taskId: t.metadata?.task_id ?? null,
    }));
}

/**
 * 读对话历史。返回压缩后的消息数组：只保留有正文的 human/ai 消息，
 * tool 调用记录和空消息丢掉 —— 给 agent 看的摘要不需要 LangChain 的原始结构。
 */
export async function agentMaxReadThread(threadId) {
  const id = String(threadId || '').trim();
  if (!id) throw new YunguError('thread_id 不能为空', { reason: 'bad_request' });
  const res = await agentMaxJson(`/threads/${encodeURIComponent(id)}/state`);
  const values = res?.body?.values ?? {};
  const messages = values.messages;
  if (!Array.isArray(messages)) {
    return { threadId: id, httpStatus: res?.httpStatus ?? null, messages: [], currentIntent: null };
  }
  const out = [];
  for (const msg of messages) {
    const role = msg?.type;
    const content = chunkText(msg);
    if (role !== 'human' && role !== 'ai') continue;
    if (!content.trim()) continue;
    out.push({
      role,
      content,
      model: msg?.response_metadata?.model_name ?? null,
    });
  }
  return {
    threadId: id,
    httpStatus: res?.httpStatus ?? null,
    currentIntent: values.current_intent ?? null,
    messages: out,
  };
}
