/**
 * lib/dingtalkMonitor/mcp.js — 只读 MCP 客户端（零依赖，Streamable HTTP / JSON-RPC 2.0）。
 *
 * 为什么不用 @modelcontextprotocol/sdk：监控服务是「纯 node + fetch」的常驻进程，
 * 和 generate.js 一样刻意不引入依赖；这里只需要 initialize / tools/list / tools/call
 * 三个方法，20 行协议足够。
 *
 * 只读是硬约束，不是提示词约束。三道闸：
 *   1. 服务端：GBrain 用 read 作用域的 token（写工具直接 insufficient_scope）；
 *      WorkDash 的 /api/mcp 本来就只放开非写工具。
 *   2. 客户端：tools/list 之后按 `allow` 白名单过滤，没在白名单里的一律不交给模型。
 *   3. 执行时：call() 再查一次白名单，工具名前面带 serverId 前缀，防串台。
 *
 * token 不写进监控配置（vault 里的 json 会被页面 GET 回显）：
 * 先读 server.tokenEnv 指向的环境变量，再读 <vault>/.workdash/dingtalk-monitor-mcp.json。
 *
 * 纯 node（只用 node: 内置 + fetch），常驻服务与 Next 侧共用。
 */

import fs from 'node:fs';
import path from 'node:path';

const TOOLS_TTL_MS = 5 * 60 * 1000;
// 1200 会把 yungu_get_schedule（~2800 字）的课程条目截掉——模型只看到
// 起床/出寝等作息项，然后如实回答「没查到课表」。课表 JSON 的有效信息
// 在后半段，上限至少要容纳完整一日的课表。
const DEFAULT_MAX_RESULT_CHARS = 6000;
const SERVER_ID_RE = /^[a-z0-9_-]+$/;

/** 工具结果截断：一条消息最多 20 条工具输出，不截断会撑爆上下文。 */
function truncate(text, max) {
  const s = String(text || '');
  if (s.length <= max) return s;
  // 从中间截会丢结构化数据的关键段（课表条目在 JSON 后半部分）。
  // 头部保留 2/3、尾部保留 1/3，尽量让条目完整。
  const head = Math.floor((max * 2) / 3);
  return `${s.slice(0, head)}…（中间已截断）${s.slice(-Math.floor(max / 3))}`;
}

function mcpTokensPath() {
  if (process.env.MONITOR_MCP_TOKENS_PATH) {
    return path.resolve(process.env.MONITOR_MCP_TOKENS_PATH);
  }
  const vault = process.env.MONITOR_VAULT_PATH || process.env.VAULT_PATH;
  return vault ? path.join(vault, '.workdash', 'dingtalk-monitor-mcp.json') : null;
}

let tokenCache = { at: 0, data: {} };
function readTokenFile() {
  const now = Date.now();
  if (now - tokenCache.at < 30 * 1000) return tokenCache.data;
  const file = mcpTokensPath();
  let data = {};
  if (file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      data = parsed?.servers && typeof parsed.servers === 'object' ? parsed.servers : {};
    } catch {
      data = {};
    }
  }
  tokenCache = { at: now, data };
  return data;
}

/** 解析一个 server 的 token：环境变量优先，其次 vault 里的凭据文件。 */
export function resolveToken(server) {
  const envName = String(server?.tokenEnv || '').trim();
  if (envName && process.env[envName]) return String(process.env[envName]).trim();
  const tokens = readTokenFile();
  const direct = tokens?.[server?.id];
  if (typeof direct === 'string') return direct.trim();
  if (direct && typeof direct === 'object') return String(direct.token || '').trim();
  return '';
}

function authHeaders(server) {
  const token = resolveToken(server);
  if (!token) return {};
  const header = String(server?.authHeader || 'Authorization');
  const prefix = server?.authPrefix === undefined ? 'Bearer ' : String(server.authPrefix);
  return { [header]: `${prefix}${token}` };
}

/**
 * 解析 MCP 的响应体：可能是纯 JSON，也可能是 SSE（`event: message` + `data: {...}`）。
 * 只取最后一条 data（本次请求的结果）；通知型事件忽略。
 */
export function parseRpcBody(raw, contentType = '') {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (contentType.includes('text/event-stream') || text.startsWith('event:') || text.includes('\ndata:')) {
    const payloads = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data) payloads.push(data);
    }
    for (let i = payloads.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(payloads[i]);
        if (parsed && (parsed.result || parsed.error)) return parsed;
      } catch {
        // 继续往前找
      }
    }
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function rpc(server, payload, { timeoutMs = 6000, sessionId } = {}) {
  if (!server?.url) throw new Error('MCP server 缺少 url');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(server.url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...authHeaders(server),
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    const body = parseRpcBody(text, res.headers.get('content-type') || '');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!body) throw new Error('响应不是合法 JSON-RPC');
    if (body.error) {
      const message = body.error.message || JSON.stringify(body.error);
      throw new Error(`${body.error.code || 'rpc'}: ${message}`);
    }
    return { result: body.result, sessionId: res.headers.get('mcp-session-id') || sessionId };
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('MCP 请求超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** initialize + tools/list。返回只读白名单里的工具（原始 MCP schema）。 */
export async function listServerTools(server, { timeoutMs = 6000 } = {}) {
  const init = await rpc(
    server,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'workdash-dingtalk-monitor', version: '1.0.0' },
      },
    },
    { timeoutMs },
  );
  const sessionId = init.sessionId;
  const listed = await rpc(
    server,
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { timeoutMs, sessionId },
  );
  const tools = Array.isArray(listed.result?.tools) ? listed.result.tools : [];
  return { tools, sessionId };
}

/**
 * `allow` 非空时按名字白名单；为空时退回「服务端标注 readOnlyHint:true」。
 * 两种情况都拒绝明确标注 destructive / 非只读的工具。
 */
export function isToolAllowed(server, tool) {
  if (!tool?.name) return false;
  const annotations = tool.annotations || {};
  if (annotations.readOnlyHint === false) return false;
  if (annotations.destructiveHint === true) return false;
  if (Array.isArray(server?.allow) && server.allow.length) {
    return server.allow.includes(tool.name);
  }
  return annotations.readOnlyHint === true;
}

/** 模型看到的工具名：`<serverId>__<toolName>`（OpenAI 要求 ^[a-zA-Z0-9_-]{1,64}$）。 */
export function qualifiedName(serverId, toolName) {
  return `${serverId}__${toolName}`;
}

function toOpenAiTool(serverId, tool) {
  return {
    type: 'function',
    function: {
      name: qualifiedName(serverId, tool.name),
      description: `[${serverId}] ${String(tool.description || '').slice(0, 300)}`,
      parameters: tool.inputSchema && typeof tool.inputSchema === 'object'
        ? tool.inputSchema
        : { type: 'object', properties: {} },
    },
  };
}

function extractText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (block.type === 'text' && block.text) parts.push(String(block.text));
    else if (block.type === 'image') parts.push('[图片内容已省略]');
    else if (block.type === 'resource' && block.resource?.text) parts.push(String(block.resource.text));
  }
  if (!parts.length && result && typeof result === 'object') return JSON.stringify(result);
  return parts.join('\n');
}

/**
 * 一个常驻进程共用一个 executor：工具清单缓存 5 分钟，配置变化时 rebuild。
 * `buildTurn()` 给出「这一次回复」的预算与调用记录，避免跨消息累计。
 */
export function createMcpExecutor({
  servers = [],
  timeoutMs = 6000,
  maxResultChars = DEFAULT_MAX_RESULT_CHARS,
  logger = console,
} = {}) {
  const enabled = (Array.isArray(servers) ? servers : []).filter(
    (s) => s && s.enabled !== false && s.url && SERVER_ID_RE.test(String(s.id || '')),
  );

  let cached = { at: 0, tools: [], byName: new Map(), servers: [] };
  let loading = null;

  async function load({ force = false } = {}) {
    if (!force && Date.now() - cached.at < TOOLS_TTL_MS) return cached;
    if (loading) return loading;
    loading = (async () => {
      const results = await Promise.all(
        enabled.map(async (server) => {
          try {
            const { tools, sessionId } = await listServerTools(server, { timeoutMs });
            const allowed = tools.filter((tool) => isToolAllowed(server, tool));
            return {
              server,
              sessionId,
              ok: true,
              toolCount: allowed.length,
              error: '',
              tools: allowed.map((tool) => ({ ...tool, qualified: qualifiedName(server.id, tool.name) })),
            };
          } catch (error) {
            logger.error?.(
              `[monitor] ${new Date().toISOString()} MCP ${server.id} 工具清单失败:`,
              error.message || error,
            );
            return {
              server,
              ok: false,
              toolCount: 0,
              error: String(error.message || error),
              tools: [],
            };
          }
        }),
      );

      const tools = [];
      const byName = new Map();
      for (const entry of results) {
        for (const tool of entry.tools) {
          tools.push(toOpenAiTool(entry.server.id, tool));
          byName.set(tool.qualified, { server: entry.server, tool, sessionId: entry.sessionId });
        }
      }
      cached = {
        at: Date.now(),
        tools,
        byName,
        servers: results.map((entry) => ({
          id: entry.server.id,
          name: entry.server.name || entry.server.id,
          url: entry.server.url,
          ok: entry.ok,
          toolCount: entry.toolCount,
          error: entry.error,
          tools: entry.tools.map((tool) => tool.name),
        })),
      };
      return cached;
    })();
    try {
      return await loading;
    } finally {
      loading = null;
    }
  }

  return {
    /** 预热/刷新工具清单（status 接口也用这个，避免页面轮询时反复打 MCP）。 */
    async ready(options) {
      const data = await load(options);
      return {
        enabled: enabled.length > 0,
        toolCount: data.tools.length,
        servers: data.servers,
      };
    },

    /** 每次生成回复单独一份预算；工具清单共享缓存。 */
    async buildTurn({ maxCalls = 3 } = {}) {
      const data = await load();
      const used = [];
      let remaining = maxCalls;
      return {
        tools: data.tools,
        used,
        get remaining() {
          return remaining;
        },
        async call(name, rawArgs) {
          const entry = data.byName.get(String(name));
          if (!entry) return { ok: false, text: `未开放的工具：${name}`, isError: true };
          if (remaining <= 0) return { ok: false, text: '本轮工具调用次数已用完', isError: true };
          remaining -= 1;
          let args = rawArgs;
          if (typeof args === 'string') {
            try {
              args = args.trim() ? JSON.parse(args) : {};
            } catch {
              args = {};
            }
          }
          if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
          try {
            const { result } = await rpc(
              entry.server,
              {
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: { name: entry.tool.name, arguments: args },
              },
              { timeoutMs, sessionId: entry.sessionId },
            );
            const text = truncate(extractText(result), maxResultChars);
            const isError = result?.isError === true;
            used.push({ server: entry.server.id, tool: entry.tool.name, ok: !isError, chars: text.length });
            return { ok: !isError, text, isError };
          } catch (error) {
            const message = String(error.message || error);
            used.push({ server: entry.server.id, tool: entry.tool.name, ok: false, error: message });
            logger.error?.(
              `[monitor] ${new Date().toISOString()} MCP 调用失败 ${entry.server.id}/${entry.tool.name}:`,
              message,
            );
            return { ok: false, text: `工具调用失败：${message}`, isError: true };
          }
        },
      };
    },
  };
}
