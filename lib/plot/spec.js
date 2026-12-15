import { jsonrepair } from 'jsonrepair';

/* 讲题图表协议（```plot 代码块）的解析与规范化。
 *
 * 模型只负责“说什么”，前端负责“怎么画”。协议刻意做成纯 JSON：
 * 没有可执行代码，表达式交给 function-plot 的数学解析器求值，
 * 因此一条消息里的图既不会碰 window，也不会碰网络。
 *
 * 最小可用形态：
 *   { "expressions": [{ "fn": "(x-3)^2" }] }
 *
 * 完整形态见本文件 normalize* 系列；所有字段都可以省略，缺省值保证
 * 模型偶尔漏字段时图仍然画得出来。
 */

export const PLOT_PALETTE = [
  '#4f7f6a', // 抹茶绿
  '#ff9500', // 橙
  '#34c759', // 绿
  '#af52de', // 紫
  '#ff3b30', // 红
  '#30b0c7', // 青
];

const MAX_EXPRESSIONS = 8;
const MAX_PARAMS = 6;
const MAX_POINTS = 12;
const MAX_ANNOTATIONS = 8;

function asNumber(value, fallback) {
  const n = typeof value === 'string' ? Number(value.trim()) : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 坐标里的 π 写法：接受 "pi/2"、"π/2"、"3*pi/2"、"2pi" 这类字符串。 */
function coordNumber(value, fallback) {
  const direct = asNumber(value, NaN);
  if (Number.isFinite(direct)) return direct;
  if (typeof value !== 'string') return fallback;
  const s = value.trim().toLowerCase().replace(/π/g, 'pi').replace(/\s+/g, '');
  const match = s.match(
    /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)?)\*?pi(?:\/([+-]?(?:\d+(?:\.\d*)?|\.\d+)))?$/,
  );
  if (!match) return fallback;
  const coef = match[1] === '' || match[1] === '+' ? 1 : match[1] === '-' ? -1 : Number(match[1]);
  const den = match[2] === undefined ? 1 : Number(match[2]);
  const result = (coef * Math.PI) / den;
  return Number.isFinite(result) ? result : fallback;
}

function clampString(value, max = 160) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** `y = ...` / `f(x) = ...` 是模型最爱写的前缀，function-plot 只认右边。 */
function normalizeExpression(fn) {
  if (typeof fn !== 'string') return null;
  let s = fn.trim();
  if (!s) return null;
  s = s.replace(/^\s*(?:y|f\s*\(\s*x\s*\))\s*=\s*/i, '');
  return s.trim() || null;
}

function normalizeDomain(value, fallback) {
  if (!Array.isArray(value) || value.length < 2) return fallback;
  let a = coordNumber(value[0], NaN);
  let b = coordNumber(value[1], NaN);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return fallback;
  if (a === b) {
    a -= 1;
    b += 1;
  }
  return a < b ? [a, b] : [b, a];
}

function normalizeParams(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const params = [];
  for (const [name, value] of Object.entries(raw)) {
    if (params.length >= MAX_PARAMS) break;
    // 参数名会作为数学解析器里的变量名，必须是合法标识符
    if (!/^[a-zA-Z_]\w*$/.test(name)) continue;
    const cfg = value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : { value };
    let min = asNumber(cfg.min, -5);
    let max = asNumber(cfg.max, 5);
    if (min === max) {
      min -= 1;
      max += 1;
    }
    if (min > max) [min, max] = [max, min];
    let step = asNumber(cfg.step, 0.1);
    if (!(step > 0)) step = 0.1;
    if (step > max - min) step = (max - min) / 20;
    let initial = asNumber(cfg.value, Number.isFinite(cfg.value) ? cfg.value : 0);
    if (initial < min) initial = min;
    if (initial > max) initial = max;
    params.push({
      name,
      label: clampString(cfg.label, 40) || name,
      min,
      max,
      step,
      value: initial,
    });
  }
  return params;
}

function normalizeExpressions(raw) {
  if (!Array.isArray(raw)) return [];
  const expressions = [];
  for (const item of raw) {
    if (expressions.length >= MAX_EXPRESSIONS) break;
    const cfg = typeof item === 'string' ? { fn: item } : item;
    if (!cfg || typeof cfg !== 'object') continue;
    const fn = normalizeExpression(cfg.fn);
    if (!fn) continue;
    const color = typeof cfg.color === 'string' && cfg.color.trim()
      ? cfg.color.trim()
      : PLOT_PALETTE[expressions.length % PLOT_PALETTE.length];
    expressions.push({
      fn,
      // 图例优先用模型写的 label；没写就把表达式本身当标签
      label: clampString(cfg.label, 80) || `y = ${fn}`,
      color,
      hidden: cfg.hidden === true,
      dashed: cfg.dashed === true,
    });
  }
  return expressions;
}

function normalizePoints(raw) {
  if (!Array.isArray(raw)) return [];
  const points = [];
  for (const item of raw) {
    if (points.length >= MAX_POINTS) break;
    let x;
    let y;
    let label = '';
    let coord = '';
    if (Array.isArray(item)) {
      x = asNumber(item[0], NaN);
      y = asNumber(item[1], NaN);
      label = clampString(item[2], 60);
    } else if (item && typeof item === 'object') {
      x = coordNumber(item.x, NaN);
      y = coordNumber(item.y, NaN);
      label = clampString(item.label ?? item.text, 60);
      // 精确坐标文本，例如 "(π/2, 1)"；不给时前端按 x/y 自动补
      coord = clampString(item.coord ?? item.coordinate, 60);
    } else {
      continue;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    points.push({ x, y, label, coord });
  }
  return points;
}

function normalizeAnnotations(raw) {
  if (!Array.isArray(raw)) return [];
  const annotations = [];
  for (const item of raw) {
    if (annotations.length >= MAX_ANNOTATIONS) break;
    if (!item || typeof item !== 'object') continue;
    const x = asNumber(item.x, NaN);
    const y = asNumber(item.y, NaN);
    const text = clampString(item.text ?? item.label, 60);
    if (!Number.isFinite(x) && !Number.isFinite(y)) continue;
    annotations.push({
      x: Number.isFinite(x) ? x : undefined,
      y: Number.isFinite(y) ? y : undefined,
      text: text || undefined,
    });
  }
  return annotations;
}

function normalizeAnimate(raw, params) {
  if (!raw || typeof raw !== 'object') return null;
  const param = typeof raw.param === 'string' ? raw.param : '';
  if (!param || !params.some((p) => p.name === param)) return null;
  const from = asNumber(raw.from, NaN);
  const to = asNumber(raw.to, NaN);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return null;
  let duration = asNumber(raw.duration, 4000);
  if (!(duration >= 300)) duration = 4000;
  return {
    param,
    from,
    to,
    duration,
    loop: raw.loop !== false,
  };
}

/**
 * 把模型给的原始文本解析成可渲染的 spec。
 * 失败时返回 { ok: false, error }，调用方应展示原始代码而不是白屏。
 */
export function parsePlotSpec(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: '图表数据为空' };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    // 模型偶尔会写尾逗号、单引号或未加引号的键；修一次再试
    try {
      data = raw.length <= 20000 ? JSON.parse(jsonrepair(raw)) : null;
    } catch {
      data = null;
    }
    if (!data || typeof data !== 'object') {
      return {
        ok: false,
        error: `JSON 解析失败：${String(error.message || error).slice(0, 120)}`,
      };
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: '图表数据必须是一个对象' };
  }

  const expressions = normalizeExpressions(data.expressions ?? data.functions);
  if (!expressions.length) {
    return { ok: false, error: '缺少 expressions（至少一条函数表达式）' };
  }

  const params = normalizeParams(data.params ?? data.sliders);
  const view = data.view && typeof data.view === 'object' ? data.view : {};

  return {
    ok: true,
    spec: {
      title: clampString(data.title, 100) || null,
      xLabel: clampString(view.xLabel, 40) || null,
      yLabel: clampString(view.yLabel, 40) || null,
      view: {
        x: normalizeDomain(view.x, [-10, 10]),
        // y 不写就由前端按初始参数采样自动定范围
        y: Array.isArray(view.y) ? normalizeDomain(view.y, null) : null,
        grid: view.grid !== false,
      },
      expressions,
      params,
      points: normalizePoints(data.points),
      annotations: normalizeAnnotations(data.annotations),
      animate: normalizeAnimate(data.animate, params),
    },
  };
}

/** 参数初始值：给渲染器和“重置”按钮共用。 */
export function initialParamValues(spec) {
  const values = {};
  for (const param of spec.params) values[param.name] = param.value;
  return values;
}
