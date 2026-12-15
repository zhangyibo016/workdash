import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';

const DIR =
  process.env.MODELS_DIR || path.join(os.homedir(), '.workdash', 'models');
const FILE = path.join(DIR, 'models.json');

export function hermesConfigPath() {
  return (
    process.env.HERMES_CONFIG || path.join(os.homedir(), '.hermes', 'config.yaml')
  );
}

function emptyVariable() {
  return {
    label: '',
    base_url: '',
    api_key: '',
    model: '',
    api_mode: 'chat_completions',
  };
}

function slug(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeVariable(v) {
  const out = { ...emptyVariable(), ...(v || {}) };
  out.label = String(out.label || '').trim();
  out.base_url = String(out.base_url || '').trim();
  out.api_key = String(out.api_key || '').trim();
  out.model = String(out.model || '').trim();
  out.api_mode =
    String(out.api_mode || 'chat_completions').trim() || 'chat_completions';
  return out;
}

// 首次读取（无 models.json）时，从当前 Hermes 配置反推一份变量，控制台一打开就是现状。
function seedFromHermes() {
  const variables = {};
  let active = '';
  try {
    const cfg = yaml.load(fs.readFileSync(hermesConfigPath(), 'utf8')) || {};
    const model = cfg.model && typeof cfg.model === 'object' ? cfg.model : {};
    const currentModel = String(model.default || model.name || '').trim();
    const currentProvider = String(model.provider || '').trim();
    const providers =
      cfg.providers && typeof cfg.providers === 'object' ? cfg.providers : {};
    for (const [id, p] of Object.entries(providers)) {
      if (!p || typeof p !== 'object') continue;
      const key = slug(id) || id;
      variables[key] = {
        label: String(p.name || id),
        base_url: String(p.base_url || ''),
        api_key: String(p.api_key || ''),
        model: key === currentProvider ? currentModel : '',
        api_mode: String(model.api_mode || 'chat_completions'),
      };
    }
    if (!Object.keys(variables).length && (currentModel || model.base_url)) {
      const key = slug(currentProvider) || slug(currentModel) || 'default';
      variables[key] = {
        label: currentProvider || currentModel || '默认',
        base_url: String(model.base_url || ''),
        api_key: '',
        model: currentModel,
        api_mode: String(model.api_mode || 'chat_completions'),
      };
    }
    active = variables[currentProvider]
      ? currentProvider
      : Object.keys(variables)[0] || '';
  } catch {
    /* 无配置：留空 */
  }
  return { version: 1, active, variables };
}

function normalize(reg) {
  const out = { version: 1, active: '', variables: {} };
  if (!reg || typeof reg !== 'object') return out;
  const vars =
    reg.variables && typeof reg.variables === 'object' ? reg.variables : {};
  for (const [id, v] of Object.entries(vars)) {
    const key = slug(id) || id;
    if (!key) continue;
    out.variables[key] = normalizeVariable(v);
  }
  const active = String(reg.active || '');
  out.active = out.variables[active] ? active : Object.keys(out.variables)[0] || '';
  return out;
}

export function load() {
  try {
    return normalize(JSON.parse(fs.readFileSync(FILE, 'utf8')));
  } catch {
    return seedFromHermes();
  }
}

export function save(reg) {
  const data = normalize(reg);
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2) + '\n');
  return data;
}

export function clientView(reg) {
  const variables = Object.entries(reg.variables).map(([id, v]) => ({
    id,
    label: v.label || id,
    base_url: v.base_url,
    api_key: v.api_key,
    model: v.model,
    api_mode: v.api_mode,
  }));
  return { version: reg.version, active: reg.active, variables };
}

export function targets() {
  return { hermes: fs.existsSync(hermesConfigPath()) };
}

function yamlScalar(v) {
  const s = String(v == null ? '' : v);
  return /^[A-Za-z0-9_:./-]+$/.test(s) ? s : JSON.stringify(s);
}

function replaceTopBlock(text, key, body) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => new RegExp('^' + key + ':').test(l));
  const block = key + ':\n' + body + '\n';
  if (start === -1) return text.replace(/\s*$/, '\n') + block;
  let end = start + 1;
  while (end < lines.length && (lines[end] === '' || /^\s/.test(lines[end]))) {
    end++;
  }
  return [
    ...lines.slice(0, start),
    ...block.replace(/\n$/, '').split('\n'),
    ...lines.slice(end),
  ].join('\n');
}

// 把变量写回本地 Hermes：providers 块（每个变量一项，slug 即变量 id）+ model 块（默认变量）。
export function applyLocal(reg) {
  const data = save(reg);
  const file = hermesConfigPath();
  const notes = [];
  if (!fs.existsSync(file)) {
    notes.push('未找到 Hermes 配置，变量已保存但未下发');
    return { notes, applied: false };
  }

  let text = fs.readFileSync(file, 'utf8');
  const vars = data.variables;

  const provLines = [];
  let provCount = 0;
  for (const [id, v] of Object.entries(vars)) {
    if (!v.base_url && !v.api_key) continue;
    provCount++;
    provLines.push('  ' + id + ':');
    provLines.push('    name: ' + yamlScalar(v.label || id));
    if (v.base_url) provLines.push('    base_url: ' + yamlScalar(v.base_url));
    if (v.api_key) provLines.push('    api_key: ' + yamlScalar(v.api_key));
    // 显式登记模型：Hermes 对自定义 provider 默认靠探测 /models 列模型，
    // 端点不可达时该 provider 会一个模型都不显示（选择器里看不到）。
    if (v.model) {
      provLines.push('    model: ' + yamlScalar(v.model));
      provLines.push('    models:');
      provLines.push('      ' + yamlScalar(v.model) + ':');
      provLines.push('        name: ' + yamlScalar(v.model));
    }
  }
  if (provLines.length) {
    text = replaceTopBlock(text, 'providers', provLines.join('\n'));
    notes.push(`Hermes providers 已更新（${provCount} 项）`);
  }

  const active = vars[data.active];
  if (active && active.model) {
    const body = [
      '  default: ' + yamlScalar(active.model),
      '  provider: ' + yamlScalar(data.active),
      '  base_url: ' + yamlScalar(active.base_url),
      '  api_mode: ' + yamlScalar(active.api_mode || 'chat_completions'),
    ].join('\n');
    text = replaceTopBlock(text, 'model', body);
    notes.push(`Hermes 主模型 → ${data.active} / ${active.model}`);
  } else {
    notes.push('未选默认变量，Hermes model 块未改');
  }

  fs.writeFileSync(file, text);
  return { notes, applied: true };
}
