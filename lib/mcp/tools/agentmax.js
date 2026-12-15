/**
 * lib/mcp/tools/agentmax.js — 超级助手（agent-max）工具组。
 *
 * ai.yungu.org/agent-max 是 LangGraph Server 协议的对话后端（逆向文档见
 * docs/yungu-agent-max-api.md）。这里把它暴露成三个 Hermes 工具：
 *
 *  1. `yungu_agentmax_threads_search` —— 列某助手（assistantId）下的会话
 *  2. `yungu_agentmax_read_thread` —— 读一个会话的完整对话历史
 *  3. `yungu_agentmax_chat` —— 发一条消息并等流结束，返回拼好的 AI 回复
 *
 * 关键取舍：runs/stream 的 SSE 流在**服务端**消费完（lib/yungu/agentMax.js
 * 逐帧收 messages/partial 拼正文），工具结果只回最终文本 —— Hermes 的
 * WebSocket 事件协议不用动，前端也不用感知 LangGraph 的存在。
 * agentmax_chat 是纯对话写操作（不改云谷任何业务数据），不走确认闸门。
 */

import { defineTool } from './index.js';
import {
  DEFAULT_ASSISTANT_ID,
  agentMaxChat,
  agentMaxReadThread,
  agentMaxSearchThreads,
} from '@/lib/yungu/agentMax.js';

async function threadsSearch(args = {}) {
  const threads = await agentMaxSearchThreads({
    assistantId: args?.assistantId,
    taskId: args?.taskId,
    limit: args?.limit,
    offset: args?.offset,
  });
  return {
    count: threads.length,
    threads,
    hint: threads.length
      ? 'threadId 可传给 yungu_agentmax_read_thread 读历史，或传给 yungu_agentmax_chat 续聊。'
      : '该助手下没有匹配的会话；用 yungu_agentmax_chat 不带 threadId 可开新会话。',
  };
}

async function readThread(args = {}) {
  const state = await agentMaxReadThread(args?.threadId);
  return state;
}

async function chat(args = {}) {
  const result = await agentMaxChat({
    threadId: args?.threadId,
    assistantId: args?.assistantId,
    message: args?.message,
    model: args?.model,
    taskId: args?.taskId,
    enableReasoning: Boolean(args?.enableReasoning),
  });
  return {
    ...result,
    hint: result.interrupted
      ? '回答到时限被截断，content 是已收到的部分；再调一次 yungu_agentmax_read_thread 可拿完整持久化内容。'
      : 'threadId 可用于续聊（传回 yungu_agentmax_chat 的 threadId）。',
  };
}

export const agentMaxTools = [
  defineTool({
    name: 'yungu_agentmax_threads_search',
    description:
      '列云谷超级助手（agent-max，ai.yungu.org）下的对话会话。按 assistantId 过滤（不传用默认智能体），' +
      '可选 taskId 只看挂在某个作业下的会话；返回 threadId/会话名/更新时间。只读。',
    inputSchema: {
      properties: {
        assistantId: {
          type: 'string',
          description: '智能体 id（agent-max 助手的 UUID）；留空用默认智能体',
        },
        taskId: { type: 'string', description: '可选：只列挂在该作业 task_id 下的会话' },
        limit: { type: 'number', description: '最多几条，默认 20，上限 100' },
        offset: { type: 'number', description: '翻页偏移' },
      },
    },
    handler: threadsSearch,
  }),
  defineTool({
    name: 'yungu_agentmax_read_thread',
    description:
      '读云谷超级助手某个会话的完整对话历史（human/ai 消息，ai 消息带实际使用的模型）。只读。',
    inputSchema: {
      properties: {
        threadId: { type: 'string', description: 'LangGraph thread id（来自 threads_search 或 chat 的返回）' },
      },
      required: ['threadId'],
    },
    handler: readThread,
  }),
  defineTool({
    name: 'yungu_agentmax_chat',
    description:
      `给云谷超级助手（agent-max）发一条消息并等回答。不传 threadId 会自动开新会话（默认助手 ${DEFAULT_ASSISTANT_ID}，` +
      '可传 assistantId 换别的智能体）。服务端等 SSE 流结束，返回完整回复 + threadId（续聊用）。' +
      '适合要用云谷助手的人设/提示词回答问题的场景；纯对话，不改云谷业务数据。写侧（会产生新会话消息）。',
    inputSchema: {
      properties: {
        message: { type: 'string', description: '要发送的消息正文' },
        threadId: { type: 'string', description: '续聊时传上次返回的 threadId；留空开新会话' },
        assistantId: { type: 'string', description: '可选：智能体 id，留空用默认' },
        model: {
          type: 'string',
          description: '可选：模型 modelCode（如 deepseek-v4.1-flash / qwen3.8-max），留空用平台默认',
        },
        taskId: { type: 'string', description: '可选：开新会话时挂到哪个作业 task_id 下' },
        enableReasoning: { type: 'boolean', description: '是否开启思考模式，默认 false' },
      },
      required: ['message'],
    },
    handler: chat,
  }),
];
