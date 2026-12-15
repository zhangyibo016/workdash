import { NextResponse } from 'next/server';
import { resolveRuntimeTarget } from '@/lib/control/runtimeTarget';

export const dynamic = 'force-dynamic';

const UPSTREAM_TIMEOUT_MS = 12_000;

/**
 * 用量网关：控制台变量优先（默认 school 的 base_url + api_key），
 * env（SCHOOL_USAGE_BASE_URL / SCHOOL_USAGE_API_KEY）兜底。
 * 注意：学校网关目前没有 /usage 接口（404），这里保持指向新网关，
 * 学校侧开放后即自动恢复。每次请求都解析，控制台改了立即生效。
 */
function usageTarget() {
  const target = resolveRuntimeTarget(process.env.SCHOOL_USAGE_VARIABLE || 'school');
  return {
    baseUrl: target?.baseUrl || (process.env.SCHOOL_USAGE_BASE_URL || 'https://api.example.com').replace(/\/+$/, ''),
    apiKey: target?.apiKey || process.env.SCHOOL_USAGE_API_KEY || '',
  };
}

// School 网关 2026-10 换血后 /usage 返回 LiteLLM 原生 key-info（{key, info:{...}}），
// 不再是旧的 {user, role, policy, timezone, key_id, limits[]}。页面（app/usage/page.js）
// 仍按旧 schema 渲染，所以在这里做一层服务端映射，页面零改动。
// 若网关哪天恢复旧结构（响应里直接带 limits 数组），原样透传。
const BUDGET_NAMES = {
  '1d': 'budget_daily_rmb',
  daily: 'budget_daily_rmb',
  '7d': 'budget_weekly_rmb',
  weekly: 'budget_weekly_rmb',
  '30d': 'budget_monthly_rmb',
  monthly: 'budget_monthly_rmb',
};

function normalize(data) {
  if (!data || typeof data !== 'object') return data;
  if (Array.isArray(data.limits)) return data;

  const info = data.info && typeof data.info === 'object' ? data.info : data;
  const meta = info.metadata && typeof info.metadata === 'object' ? info.metadata : {};
  const usage =
    info.budget_limits_usage && typeof info.budget_limits_usage === 'object'
      ? info.budget_limits_usage
      : {};
  const limits = [];

  for (const b of Array.isArray(info.budget_limits) ? info.budget_limits : []) {
    const duration = String(b?.budget_duration || '');
    const name = BUDGET_NAMES[duration];
    const max = Number(b?.max_budget);
    if (!name || !Number.isFinite(max) || max <= 0) continue;
    limits.push({
      name,
      used: Number(usage[duration]?.current_spend ?? info.spend ?? 0),
      reserved: 0,
      limit: max,
    });
  }

  // key-info 只给上限，不给窗口内的实时已用量，速率卡的 used 先置 0。
  const rate = (name, value) => {
    const v = Number(value);
    if (!Number.isFinite(v) || v <= 0) return;
    limits.push({ name, used: 0, reserved: 0, limit: v });
  };
  rate('tokens_per_minute', info.tpm_limit);
  rate('requests_per_minute', info.rpm_limit);
  rate('concurrent_requests', info.max_parallel_requests);

  // 预算重置时间带时区偏移（如 +08:00），顺手当页面的时区展示用。
  const timezone = (Array.isArray(info.budget_limits) ? info.budget_limits : [])
    .map((b) => String(b?.reset_at || '').match(/([+-]\d{2}:\d{2})$/)?.[1])
    .find(Boolean);

  return {
    user: meta.display_name || info.key_alias || info.user_id || null,
    role: meta.role || null,
    policy: info.status || null,
    timezone: timezone || null,
    key_id: info.legacy_key_id || data.key || null,
    currency: meta.currency || 'CNY',
    spend: info.spend ?? null,
    total_spend: info.total_spend ?? null,
    models: Array.isArray(info.models) ? info.models : [],
    limits,
  };
}

export async function GET() {
  const { baseUrl: BASE_URL, apiKey: API_KEY } = usageTarget();
  if (!API_KEY) {
    return NextResponse.json(
      { ok: false, error: 'no_key', message: '未配置 SCHOOL_USAGE_API_KEY' },
      { status: 500 },
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}/usage`, {
      headers: { authorization: `Bearer ${API_KEY}` },
      signal: controller.signal,
      cache: 'no-store',
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return NextResponse.json(
        { ok: false, error: 'bad_json', status: res.status, message: text.slice(0, 200) },
        { status: 502 },
      );
    }
    if (!res.ok) {
      return NextResponse.json(
        { ok: false, error: 'upstream_error', status: res.status, message: data },
        { status: 502 },
      );
    }
    return NextResponse.json(
      { ok: true, fetchedAt: new Date().toISOString(), data: normalize(data) },
      { headers: { 'cache-control': 'no-store' } },
    );
  } catch (e) {
    const aborted = e?.name === 'AbortError';
    return NextResponse.json(
      {
        ok: false,
        error: aborted ? 'timeout' : 'unreachable',
        message: aborted
          ? `请求 ${BASE_URL} 超时`
          : `无法连接 ${BASE_URL}：${String(e?.message || e)}`,
      },
      { status: 502 },
    );
  } finally {
    clearTimeout(timer);
  }
}
