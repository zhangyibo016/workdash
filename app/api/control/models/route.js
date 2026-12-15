import fs from 'node:fs';

import {
  load,
  apply,
  gbrainSync,
  hermesSync,
  hermesPlans,
  requestReindex,
  reindexStatus,
  SLOTS,
  SLOT_CATEGORIES,
  EMBED_INFO,
  GBRAIN_RECIPES,
  HERMES_ROLES,
  WORKDASH_GROUPS,
  WORKDASH_SLOTS,
  ENGLISH_SLOTS,
} from '@/lib/control/models';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The English sidecar owns the live model config; the registry only stores
// console overrides. Expose the effective TTS/ASR model names (never keys or
// base URLs) so the console can show the real current value.
function englishRuntime() {
  const file = process.env.ENGLISH_CONFIG || '/app/english-center/config.json';
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      tts: String(cfg?.tts?.model || ''),
      asr: String(cfg?.asr?.model || ''),
    };
  } catch {
    return {};
  }
}

export async function GET() {
  const registry = load();
  // TTS / ASR 的云端选项：从变量池里所有跟语音相关的模型名动态生成
  const vars = Object.values(registry.variables || {});
  const withCloud = (slot) => {
    if (slot.kind === 'llm' || !slot.options) return slot;
    const found = [];
    const push = (m) => {
      if (!m) return;
      if (slot.id === 'tts' && /tts/i.test(m)) found.push('stepfun:' + m);
      if (slot.id === 'asr' && /asr/i.test(m) && !/tts|chat|realtime/i.test(m)) found.push('stepfun:' + m);
    };
    for (const v of vars) {
      for (const m of v.models || []) push(m);
      push(v.model);
    }
    const extra = [...new Set(found)]
      .filter((x) => !slot.options.some((o) => o.value === x))
      .map((x) => ({ value: x, label: '云端 · ' + x.slice(x.indexOf(':') + 1) }));
    return { ...slot, options: [...slot.options, ...extra] };
  };
  return Response.json({
    registry,
    slots: SLOTS,
    categories: SLOT_CATEGORIES,
    embed: EMBED_INFO,
    recipes: GBRAIN_RECIPES,
    hermesRoles: HERMES_ROLES,
    workdashGroups: WORKDASH_GROUPS,
    workdashSlots: WORKDASH_SLOTS,
    englishSlots: ENGLISH_SLOTS.map(withCloud),
    englishRuntime: englishRuntime(),
    hermesPlan: hermesPlans(registry),
    sync: gbrainSync(),
    hermesSync: hermesSync(),
    reindex: reindexStatus(),
  });
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return Response.json({ error: '请求格式不正确' }, { status: 400 });
  }
  if (!body || typeof body !== 'object') {
    return Response.json({ error: '请求格式不正确' }, { status: 400 });
  }
  try {
    // { reindex: true } = 保存期望状态并发起「重建向量索引」请求。
    if (body.reindex) {
      if (!body.registry || typeof body.registry !== 'object') {
        return Response.json({ error: '缺少 registry' }, { status: 400 });
      }
      const result = await requestReindex(body.registry, { max_cost_usd: body.max_cost_usd });
      return Response.json(result.error ? { ...result, ok: false } : result, {
        status: result.error ? 400 : 200,
      });
    }
    if (!body.registry || typeof body.registry !== 'object') {
      return Response.json({ error: '缺少 registry' }, { status: 400 });
    }
    const result = await apply(body.registry);
    return Response.json(result);
  } catch (e) {
    return Response.json({ error: String((e && e.message) || e) }, { status: 500 });
  }
}
