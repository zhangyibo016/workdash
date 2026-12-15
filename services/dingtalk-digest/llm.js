/**
 * services/dingtalk-digest/llm.js — digest 编译的模型接入。
 *
 * 模型配置不在本服务：与全栈一致，收敛到控制台「模型管理」页（/control，
 * 落盘 $MODELS_DIR/models.json，宿主 ~/workdash/control-models/）。本模块
 * 解析 workdash「digest」槽位（控制台里可换 magpie 网关内的任意模型），槽位
 * 的 base_url 即 magpie 网关地址——除网关外不出现任何直连模型 URL。
 *
 * 运行时解析逻辑与 lib/control/runtimeModels.js 的 slotTarget('digest') 一致
 * （plain node 不能 import '@/' 别名，这里镜像同一份语义，mtime 缓存使控制台
 * 保存后下一次调用即生效，无需重启）。
 *
 * 槽位未配置时降级：尝试 'magpie-workdash' 变量本身；再不行返回 {ok:false}，
 * 由窗口状态机把该窗口标为 partial 重试——绝不静默丢窗口。
 */

import fs from 'node:fs';
import path from 'node:path';
const FILE = path.join(process.env.MODELS_DIR || '/app/models', 'models.json');
const SLOT_ID = process.env.DIGEST_LLM_SLOT || 'digest';
const FALLBACK_VAR = process.env.DIGEST_LLM_FALLBACK_VAR || 'magpie-workdash';
const TIMEOUT_MS = Math.max(
  10_000,
  parseInt(process.env.DIGEST_LLM_TIMEOUT_MS || '180000', 10),
);
const ATTEMPTS = Math.max(1, parseInt(process.env.DIGEST_LLM_ATTEMPTS || '3', 10));

let cache = { mtimeMs: -2, reg: null };
const warned = new Set();

function registry() {
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(FILE).mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  if (mtimeMs === cache.mtimeMs) return cache.reg;
  let reg = null;
  try {
    reg = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    reg = null;
  }
  cache = { mtimeMs, reg };
  return reg;
}

function noteOnce(key, message) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[digest-llm] ${message}`);
}

function variableTarget(v, model) {
  if (!v) return null;
  const baseUrl = String(v.base_url || '').replace(/\/+$/, '');
  const resolvedModel = String(model || '').trim() || String(v.model || '').trim();
  if (!baseUrl || !resolvedModel) return null;
  return {
    baseUrl,
    apiKey: String(v.api_key || ''),
    model: resolvedModel,
    apiMode: String(v.api_mode || 'chat_completions'),
  };
}

/**
 * 解析 digest 槽位 → {baseUrl, apiKey, model, apiMode} | null。
 * 控制台保存后下一次调用即生效（mtime 缓存）。
 */
export function resolveTarget() {
  const reg = registry();
  if (!reg) {
    noteOnce('no-registry', '模型中枢注册表不可读（检查 MODELS_DIR 挂载）');
    return null;
  }
  // 1) workdash.digest 槽位：var + 槽内选定的模型（控制台「WorkDash 槽位」里选）
  const ref = (reg.workdash || {})[SLOT_ID] || {};
  let v = (reg.variables || {})[ref.var];
  if (v) {
    const target = variableTarget(v, ref.model);
    if (target) return target;
  } else {
    noteOnce(
      `slot:${SLOT_ID}`,
      `控制台未配置 workdash「${SLOT_ID}」槽位，尝试变量「${FALLBACK_VAR}」兜底；在 /control 模型管理里选变量即可统一管理`,
    );
  }
  // 2) 兜底：magpie-workdash 变量本身的默认模型（magpie 网关）
  v = (reg.variables || {})[FALLBACK_VAR];
  const fallback = variableTarget(v, null);
  if (!fallback) noteOnce('no-fallback', `变量「${FALLBACK_VAR}」也不可用，本窗口将标记 partial`);
  return fallback;
}

export function llmConfigured() {
  return resolveTarget() !== null;
}

function extractJson(text) {
  // Models like to wrap JSON in fences or prose; take the outermost object.
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('no JSON object in LLM response');
  return JSON.parse(candidate.slice(start, end + 1));
}

function textFromAnthropic(body) {
  return (body?.content || [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/**
 * 单轮补全，要求 JSON 输出。
 * @returns {Promise<{ok: true, data: object} | {ok: false, error: string}>}
 */
export async function llmJson(system, user, opts = {}) {
  const target = resolveTarget();
  if (!target) return { ok: false, error: '模型未配置：控制台 /control 里没有可用的 digest 槽位' };
  const maxTokens = opts.maxTokens ?? 4000;
  let lastError = 'unknown';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      let res;
      if (target.apiMode === 'anthropic_messages') {
        res = await fetch(`${target.baseUrl}/messages`, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'x-api-key': target.apiKey,
            Authorization: `Bearer ${target.apiKey}`,
            'Content-Type': 'application/json',
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: target.model,
            max_tokens: maxTokens,
            system,
            messages: [{ role: 'user', content: user }],
          }),
        });
      } else {
        res = await fetch(`${target.baseUrl}/chat/completions`, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${target.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: target.model,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            temperature: opts.temperature ?? 0.2,
            max_tokens: maxTokens,
          }),
        });
      }
      clearTimeout(timer);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const text =
        target.apiMode === 'anthropic_messages'
          ? textFromAnthropic(body)
          : String(body?.choices?.[0]?.message?.content || '').trim();
      if (!text) throw new Error('empty LLM response');
      if (process.env.DIGEST_DEBUG_LLM) {
        const dbgDir = process.env.DIGEST_DEBUG_DIR || '/data/dingtalk-media/digest-staging/debug';
        try {
          const fs = await import('node:fs');
          fs.mkdirSync(dbgDir, { recursive: true });
          fs.writeFileSync(
            path.join(dbgDir, `llm-${Date.now()}.json`),
            JSON.stringify({ system: system.slice(0, 500), user: user.slice(-3000), raw: text }, null, 1),
          );
        } catch {}
      }
      return { ok: true, data: extractJson(text) };
    } catch (error) {
      clearTimeout(timer);
      lastError = error?.message || String(error);
      if (attempt < ATTEMPTS) {
        const wait = Math.min(30_000, 1000 * 2 ** (attempt - 1));
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }
  return { ok: false, error: lastError };
}
