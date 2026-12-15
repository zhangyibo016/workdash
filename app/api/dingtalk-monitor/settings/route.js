import { loadSettings, saveSettings } from '@/lib/dingtalkMonitor/settings';
import { attachConversationTypes } from '@/lib/dingtalkMonitor/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** GET /api/dingtalk-monitor/settings — 读取监视配置（含默认值与存储位置）。 */
export async function GET() {
  const settings = await loadSettings();
  return Response.json(settings, { headers: NO_STORE });
}

/**
 * POST /api/dingtalk-monitor/settings
 * body: { settings?: object, enabled?: boolean }
 * 只改传入的字段；页面保存整份配置，开关可只传 enabled。
 * 保存前给每个会话补全 type（group/single），监控服务据此决定拉起哪些消费者。
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: '请求格式不正确' },
      { status: 400, headers: NO_STORE },
    );
  }
  if (!body || typeof body !== 'object') {
    return Response.json(
      { error: '请求格式不正确' },
      { status: 400, headers: NO_STORE },
    );
  }

  const patch = {};
  if (body.settings && typeof body.settings === 'object') {
    Object.assign(patch, body.settings);
  }
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
  if (Array.isArray(patch.groups)) {
    patch.groups = await attachConversationTypes(patch.groups);
  }

  try {
    const saved = await saveSettings(patch);
    return Response.json(saved, { headers: NO_STORE });
  } catch (error) {
    return Response.json(
      { error: String((error && error.message) || error) },
      { status: 500, headers: NO_STORE },
    );
  }
}
