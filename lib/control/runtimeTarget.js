/**
 * lib/control/runtimeTarget.js — 运行时从模型中枢（models.json）解析一个变量。
 *
 * 与 generate.js 的 resolveModelVariable 同款逻辑，但导出成通用入口：
 * 会议流水线/嵌入/用量面板/微调实验室等场景都改为「控制台变量优先，
 * env 兜底」，网关换地址只改控制台一处。
 *
 * 每次调用都重读 models.json —— 控制台保存后立即生效，无需重启。
 * 模型变量按 id 或 label 匹配（控制台改名不断链）。
 */

import fs from 'node:fs';
import path from 'node:path';

const MODELS_DIR = process.env.MODELS_DIR || '/app/models';

export function resolveRuntimeTarget(preferredId = 'school') {
  const want = String(preferredId || '').trim();
  if (!want) return null;
  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(path.join(MODELS_DIR, 'models.json'), 'utf8'));
  } catch {
    return null;
  }
  const vars = registry?.variables || {};
  let id = vars[want] ? want : '';
  if (!id) {
    for (const [key, value] of Object.entries(vars)) {
      if (String(value?.label || '') === want) {
        id = key;
        break;
      }
    }
  }
  if (!id) return null;
  const v = vars[id] || {};
  if (!String(v.base_url || '').trim()) return null;
  return {
    id,
    baseUrl: String(v.base_url || '').replace(/\/+$/, ''),
    apiKey: String(v.api_key || ''),
    model: String(v.model || ''),
  };
}
