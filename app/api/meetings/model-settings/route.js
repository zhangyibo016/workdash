import { NextResponse } from 'next/server';
import {
  apply,
  load,
  variableModels,
  workdashResolve,
  WORKDASH_SLOTS,
} from '@/lib/control/models';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Meetings 页的「模型设置」：读写 models.json 的 workdash 区（会议摘要 /
// 会议轻任务 / 录音转写 ASR）。与控制台共用同一份注册表和生效路径，只是：
//  1. 只暴露这三个槽位，界面更聚焦；
//  2. 剔除敏感数据 —— 变量只回 label / 接口域名 / 模型名，
//     api_key 与完整 base_url 永远不出服务端。

// 只暴露 group === 'meeting' 的槽位：控制台的 WorkDash 区还包含聊天语音、
// 微调实验室、opencode 代理等槽位，那些不属于会议流程，不该出现在这里。
const MEETING_SLOTS = WORKDASH_SLOTS.filter((s) => (s.group || 'meeting') === 'meeting');
const SLOT_IDS = new Set(MEETING_SLOTS.map((s) => s.id));

function hostOf(u) {
  try {
    return new URL(String(u)).host;
  } catch {
    return '';
  }
}

function sanitizedState(reg) {
  const variables = Object.entries(reg.variables || {}).map(([id, v]) => ({
    id,
    label: v.label || id,
    host: hostOf(v.base_url),
    model: v.model || '',
    models: variableModels(v),
  }));

  const slots = MEETING_SLOTS.map((slot) => {
    const ref = (reg.workdash || {})[slot.id] || {};
    const v = (reg.variables || {})[ref.var] || null;
    const resolved = workdashResolve(reg, slot.id);
    return {
      id: slot.id,
      label: slot.label,
      desc: slot.desc || '',
      kind: slot.kind || 'llm',
      var: ref.var || '',
      model: ref.model || '',
      variableModels: variableModels(v),
      current: v && resolved
        ? `${ref.var}:${resolved.model}${ref.model ? '（细分）' : ''} · ${hostOf(v.base_url)}`
        : null,
    };
  });

  return { slots, variables };
}

export async function GET() {
  try {
    return NextResponse.json(sanitizedState(load()));
  } catch (error) {
    console.error('Error loading meeting model settings:', error);
    return NextResponse.json({ error: '加载模型设置失败' }, { status: 500 });
  }
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
  }

  const patch = body && body.slots;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return NextResponse.json({ error: '缺少 slots' }, { status: 400 });
  }

  const reg = load();
  const workdash = { ...(reg.workdash || {}) };
  for (const [slotId, ref] of Object.entries(patch)) {
    if (!SLOT_IDS.has(slotId)) {
      return NextResponse.json({ error: `未知槽位：${slotId}` }, { status: 400 });
    }
    const varId = String((ref && ref.var) || '').trim();
    if (varId && !(reg.variables || {})[varId]) {
      return NextResponse.json({ error: `未知变量：${varId}` }, { status: 400 });
    }
    workdash[slotId] = { var: varId, model: String((ref && ref.model) || '').trim() };
  }

  try {
    const result = await apply({ ...reg, workdash });
    return NextResponse.json({
      ok: true,
      notes: result.extra || [],
      ...sanitizedState(load()),
    });
  } catch (error) {
    console.error('Error saving meeting model settings:', error);
    return NextResponse.json({ error: String((error && error.message) || error) }, { status: 500 });
  }
}
