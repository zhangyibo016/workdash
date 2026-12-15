import { NextResponse } from 'next/server';
import { requireAgentAuth } from '@/lib/agentAuth';
import { agentTools, findAgentTool } from '@/lib/mcp/registry';
import { validateArgs } from '@/lib/mcp/validate';

/**
 * WorkDash 的 MCP 端点（Streamable HTTP，JSON-RPC 2.0），供 Hermes 的
 * `hermes mcp add workdash --url ...` 接入。
 *
 * 只实现了对话里会用到的子集：
 *   initialize / ping / tools/list / tools/call / notifications/*
 * 不做 SSE 服务端推送 —— 工具调用结果一次性返回就够了（MCP 允许纯
 * POST 请求/响应模式，无通知、无流）。
 *
 * 安全：所有请求必须带 x-hermes-session-token（.env 里的 AGENT_API_TOKEN
 * 或 Hermes 会话 token）后才放行。
 *
 * 写操作边界：模型只能调用 `workdash_action_prepare` 生成待确认记录，真正的
 * 执行发生在用户于页面确认之后。这里没有能直接改系统的工具。
 */

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SERVER_INFO = {
  name: 'workdash',
  version: '0.2.0',
};

// 写侧工具：annotations 里 readOnlyHint=false。其余一律视为只读。
// （yungu_download_attachment 会往 ~/Downloads 写文件，yungu_courseware_download
// 会往 vault 写课件，都算写侧。）
const NON_READ_ONLY = new Set([
  'yungu_download_attachment',
  'yungu_courseware_download',
  'yungu_submit_prepare',
  'workdash_action_prepare',
  // markRead=true 会把已读状态镜像回 IMAP。
  'mail_read_thread',
]);

// 回显客户端声明的协议版本而非写死一个：Hermes 升级协议版本时
// 不必跟着改这里。
const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

function jsonResponse(payload, status = 200) {
  return NextResponse.json(payload, { status, headers: NO_STORE });
}

function resultWith(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function errorWith(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } };
}

// MCP 协议错误码
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

async function handleRequest(body) {
  if (typeof body?.method !== 'string') {
    return errorWith(body?.id ?? null, INVALID_REQUEST, '缺少 method');
  }

  const method = body.method;
  const id = 'id' in body ? body.id : null;

  // 通知（无 id）不返回内容，202 空响应。
  if (method.startsWith('notifications/')) {
    return null;
  }
  if (method === 'notifications/initialized') {
    return null;
  }

  if (method === 'initialize') {
    return resultWith(id, {
      protocolVersion: body.params?.protocolVersion || '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        '这是 workdash 的 MCP 面：可查询云谷作业/课表/状态/课件、日历事件、' +
        '知识库笔记列表/读取/检索、钉钉会话与消息、任务/灵感/会议看板、会议流水线任务；' +
        '云谷读接口的长尾可用 yungu_api_get 直接 GET（写接口会被拒绝）。\n\n' +
        '【写操作与许可】你不具备直接改动系统的能力：任何写操作（创建/修改/删除日历事件、' +
        '写或新建笔记、发钉钉消息、改看板等）都必须先用 workdash_action_prepare，' +
        '提交作业用 yungu_submit_prepare，生成一条待确认记录并返回 code；' +
        '在用户没有明确许可、且记录尚未被执行前，不得声称已执行，也不要绕过该流程自行"动手"。\n\n' +
        '【钉钉日程】改/删钉钉日历时必须先取得真实 eventId：用 calendar_dingtalk_list_events ' +
        '（或 calendar_dingtalk_list_instances）查，不能用 calendar_list_events 返回的本地/CalDAV id。' +
        '改一个循环实例只影响那一次，传系列 id 才会改整个系列；update 改时间必须 start+end 一起给。\n\n' +
        '【会议室】用户需要会议室时，先调用 calendar_dingtalk_suggest_rooms（传日程的 start/end，默认按距 4 楼' +
        '由近到远排序，可加 roomName / capacity / recurring），它会自动跨分组找空房并返回 best.roomId；' +
        '然后把该 roomId 放进 calendar.dingtalk_create 的 rooms 一起创建，已有日程用 calendar.dingtalk_room_add。' +
        '不要凭房间名猜 roomId。customApprovalProcess=true 的会议室 API 订不了，supportRecurring=false 不能用于循环日程，' +
        '循环日程必须 rangeType=endDate。location 只是文本备注，不等于订房。\n\n' +
        '【附件理解】需要读取附件正文时，用云谷/钉钉的 read 工具真正读取，' +
        '不要凭文件名或先验知识猜测内容：PDF/Office/iWork/EPUB/文本会被提取为文本，' +
        '图片以 image block 返回（可直接看图）。\n\n' +
        '【作业】只有当用户在问某条具体作业时，才先用 yungu_get_task_context 取得该作业的' +
        '要求正文、附件清单与作答纪律，再用 yungu_read_attachment 逐个读取附件。',
    });
  }

  if (method === 'ping') {
    return resultWith(id, {});
  }

  if (method === 'tools/list') {
    return resultWith(id, {
      tools: agentTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: !NON_READ_ONLY.has(tool.name),
          destructiveHint: false,
        },
      })),
    });
  }

  if (method === 'tools/call') {
    const name = body.params?.name;
    const args = body.params?.arguments ?? {};
    const tool = findAgentTool(name);
    if (!tool) {
      return resultWith(id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: false, error: `工具不存在: ${name}` }),
          },
        ],
        isError: true,
      });
    }
    // 参数校验走同一套 schema，非法参数按 -32602 INVALID_PARAMS 返回，
    // handler 里就不用再各自堆重复的校验。
    const argErrors = args === null || typeof args !== 'object' || Array.isArray(args)
      ? ['arguments 必须是对象']
      : validateArgs(tool.inputSchema, args);
    if (argErrors.length > 0) {
      return errorWith(id, INVALID_PARAMS, `参数错误：${argErrors.join('；')}`, { tool: name });
    }
    try {
      const data = await tool.handler(args);
      // A handler may return `{ __mcpContent: [...] }` to emit raw MCP content
      // blocks — used by the attachment readers to hand images to a
      // vision-capable model as real image content rather than base64 in text.
      if (data && Array.isArray(data.__mcpContent)) {
        return resultWith(id, { content: data.__mcpContent, isError: false });
      }

      return resultWith(id, {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        isError: false,
      });
    } catch (error) {
      const data = {
        ok: false,
        error: error.message || '工具执行失败',
        reason: error.reason || 'unknown',
      };
      return resultWith(id, {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        isError: true,
      });
    }
  }

  return errorWith(id, METHOD_NOT_FOUND, `未知方法: ${method}`);
}

export async function POST(request) {
  const denied = requireAgentAuth(request);
  if (denied) return denied;

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(errorWith(null, PARSE_ERROR, '请求体不是合法 JSON'), 200);
  }
  if (typeof body?.jsonrpc !== 'string' || body.jsonrpc !== '2.0') {
    return jsonResponse(errorWith(body?.id ?? null, INVALID_REQUEST, '缺 jsonrpc=2.0'), 200);
  }

  const result = await handleRequest(body);
  if (result === null) {
    // 通知：MCP 约定返回 202 空响应
    return new Response(null, { status: 202, headers: NO_STORE });
  }
  return jsonResponse(result);
}

// 纯 POST 模式：不支持 SSE，GET 明确 405，方便客户端探测后回退。
export async function GET() {
  return NextResponse.json(
    { error: 'this endpoint uses POST-only streamable HTTP (no SSE stream)' },
    { status: 405, headers: NO_STORE },
  );
}