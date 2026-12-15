import { loadSettings, statePath, auditPath } from '@/lib/dingtalkMonitor/settings';
import { loadState, readAudit } from '@/lib/dingtalkMonitor/state';
import { listModelVariables, resolveModelVariable } from '@/lib/dingtalkMonitor/generate';
import { createMcpExecutor } from '@/lib/dingtalkMonitor/mcp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const HEARTBEAT_FRESH_MS = 90_000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** MCP 状态缓存：页面每几秒轮询一次，不能每次都重新握手。 */
let mcpStatusCache = { key: '', at: 0, value: null };

async function mcpStatus(mcpConfig) {
  if (!mcpConfig?.enabled) {
    return { enabled: false, toolCount: 0, servers: [], note: '未启用' };
  }
  const key = JSON.stringify(mcpConfig.servers || []) + `|${mcpConfig.timeoutMs}`;
  if (mcpStatusCache.key === key && Date.now() - mcpStatusCache.at < 60_000) {
    return mcpStatusCache.value;
  }
  try {
    const executor = createMcpExecutor({
      servers: mcpConfig.servers || [],
      timeoutMs: Math.min(Number(mcpConfig.timeoutMs) || 6000, 8000),
      logger: { error: () => {} },
    });
    const value = await executor.ready();
    mcpStatusCache = { key, at: Date.now(), value };
    return value;
  } catch (error) {
    return {
      enabled: true,
      toolCount: 0,
      servers: [],
      error: String(error?.message || error),
    };
  }
}

/**
 * GET /api/dingtalk-monitor/status?auditLimit=50
 * 运行状态 + 计数 + 最近审计。服务是否在线靠心跳文件判断（容器无法直接问进程）。
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const auditLimit = Math.min(
    Math.max(Number(searchParams.get('auditLimit')) || 50, 1),
    500,
  );

  const [settings, state] = await Promise.all([
    loadSettings(),
    loadState(statePath()),
  ]);
  const audit = await readAudit(auditPath(), auditLimit);
  const mcp = await mcpStatus(settings.global?.mcp);

  const now = Date.now();
  const heartbeatAgeMs = state.heartbeat ? now - state.heartbeat : null;
  const running =
    heartbeatAgeMs !== null && heartbeatAgeMs >= 0 && heartbeatAgeMs < HEARTBEAT_FRESH_MS;

  const sends = Array.isArray(state.sends) ? state.sends : [];
  const sentLastHour = sends.filter((ts) => ts > now - HOUR_MS).length;
  const sentLastDay = sends.filter((ts) => ts > now - DAY_MS).length;

  let model = null;
  const variable = settings.model?.variable || '';
  if (variable) {
    const resolved = resolveModelVariable(variable);
    model = resolved
      ? { variable, id: resolved.id, model: resolved.model, baseUrl: resolved.baseUrl }
      : { variable, unresolved: true };
  }

  return Response.json(
    {
      service: {
        running,
        heartbeatAgeMs,
        startedAt: state.startedAt || null,
      },
      health: state.health || null,
      enabled: settings.enabled,
      listeners: state.listeners || [],
      counts: {
        sentLastHour,
        sentLastDay,
        configuredGroups: settings.groups.length,
        enabledGroups: settings.groups.filter((g) => g.enabled).length,
      },
      model,
      modelVariables: listModelVariables(),
      mcp,
      storage: settings.storage || null,
      readError: settings.readError || null,
      audit,
    },
    { headers: NO_STORE },
  );
}
