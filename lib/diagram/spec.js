import { jsonrepair } from 'jsonrepair';

/* 教学示意图协议（```diagram 代码块）的解析与规范化。
 *
 * 和 ```plot 分工：plot 画函数曲线，diagram 画几何图形、流程图/关系图、
 * 统计图。模型只输出声明式 JSON，前端用 SVG 渲染，不执行任何代码。
 */

export const DIAGRAM_PALETTE = [
  '#4f7f6a',
  '#ff9500',
  '#34c759',
  '#af52de',
  '#ff3b30',
  '#30b0c7',
  '#f2af00',
  '#8e8e93',
];

const MAX_SHAPES = 120;
const MAX_NODES = 40;
const MAX_EDGES = 80;
const MAX_LABELS = 20;
const MAX_SERIES = 6;
const MAX_POINTS = 80;
const MAX_FLOW_STEPS = 12;

function asNumber(value, fallback) {
  const n = typeof value === 'string' ? Number(value.trim()) : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampString(value, max = 120) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function safeColor(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const s = value.trim();
  if (/^#[0-9a-f]{3,8}$/i.test(s)) return s;
  if (/^[a-z]{3,20}$/i.test(s)) return s;
  if (/^(rgb|hsl)a?\([0-9.,%\s/]+\)$/i.test(s)) return s;
  return fallback;
}

function normalizeDomain(value, fallback) {
  if (!Array.isArray(value) || value.length < 2) return fallback;
  let a = asNumber(value[0], NaN);
  let b = asNumber(value[1], NaN);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return fallback;
  if (a === b) {
    a -= 1;
    b += 1;
  }
  return a < b ? [a, b] : [b, a];
}

function normalizePoints(value) {
  if (!Array.isArray(value)) return [];
  const points = [];
  for (const item of value.slice(0, MAX_POINTS)) {
    if (Array.isArray(item)) {
      const x = asNumber(item[0], NaN);
      const y = asNumber(item[1], NaN);
      if (Number.isFinite(x) && Number.isFinite(y)) points.push([x, y]);
    } else if (item && typeof item === 'object') {
      const x = asNumber(item.x, NaN);
      const y = asNumber(item.y, NaN);
      if (Number.isFinite(x) && Number.isFinite(y)) points.push([x, y]);
    }
  }
  return points;
}

function normalizeChart(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = ['bar', 'line', 'pie'].includes(raw.type) ? raw.type : 'bar';
  const labels = Array.isArray(raw.labels)
    ? raw.labels.slice(0, MAX_LABELS).map((label) => clampString(label, 32))
    : [];

  let seriesRaw = Array.isArray(raw.series) ? raw.series : [];
  if (!seriesRaw.length && Array.isArray(raw.values)) {
    seriesRaw = [{ name: raw.name || '数据', values: raw.values }];
  }

  const series = seriesRaw
    .slice(0, MAX_SERIES)
    .map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      return {
        name: clampString(item.name, 30) || `数据 ${index + 1}`,
        values: (Array.isArray(item.values) ? item.values : [])
          .slice(0, MAX_LABELS)
          .map((value) => asNumber(value, 0)),
        color: safeColor(item.color, DIAGRAM_PALETTE[index % DIAGRAM_PALETTE.length]),
      };
    })
    .filter(Boolean);

  const longest = Math.max(
    labels.length,
    ...series.map((item) => item.values.length),
    0,
  );
  if (!longest || !series.length) return null;

  while (labels.length < longest) labels.push(String(labels.length + 1));
  for (const item of series) {
    while (item.values.length < longest) item.values.push(0);
  }

  return {
    type,
    labels,
    series,
    xLabel: clampString(raw.xLabel, 40) || null,
    yLabel: clampString(raw.yLabel, 40) || null,
  };
}

const FLOW_SHAPES = new Set(['rect', 'round', 'diamond', 'ellipse']);

function normalizeFlowSteps(raw, ids, edgeCount) {
  if (!Array.isArray(raw)) return [];
  const steps = [];
  for (const item of raw.slice(0, MAX_FLOW_STEPS)) {
    if (!item || typeof item !== 'object') continue;
    const nodes = Array.isArray(item.nodes)
      ? item.nodes.map((id) => clampString(id, 40)).filter((id) => ids.has(id))
      : [];
    const edges = Array.isArray(item.edges)
      ? item.edges
          .map((index) => asNumber(index, -1))
          .filter((index) => Number.isInteger(index) && index >= 0 && index < edgeCount)
      : [];
    const text = clampString(item.text, 300);
    const title = clampString(item.title, 60);
    if (!text && !title && !nodes.length && !edges.length) continue;
    steps.push({ title, text, nodes, edges });
  }
  return steps;
}

function normalizeFlow(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const nodes = [];
  const ids = new Set();
  for (const item of Array.isArray(raw.nodes) ? raw.nodes.slice(0, MAX_NODES) : []) {
    if (!item || typeof item !== 'object') continue;
    const id = clampString(item.id, 40);
    const x = asNumber(item.x, NaN);
    const y = asNumber(item.y, NaN);
    if (!id || ids.has(id) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    ids.add(id);
    nodes.push({
      id,
      text: clampString(item.text ?? item.label, 120),
      x,
      y,
      // 0 表示没写，由渲染器按 view 范围给默认宽高
      w: Math.max(0, asNumber(item.w, 0)),
      h: Math.max(0, asNumber(item.h, 0)),
      shape: FLOW_SHAPES.has(item.shape) ? item.shape : 'rect',
      color: safeColor(item.color, '#4f7f6a'),
    });
  }
  if (!nodes.length) return null;

  const edges = [];
  for (const item of Array.isArray(raw.edges) ? raw.edges.slice(0, MAX_EDGES) : []) {
    if (!item || typeof item !== 'object') continue;
    const from = clampString(item.from, 40);
    const to = clampString(item.to, 40);
    if (!ids.has(from) || !ids.has(to) || from === to) continue;
    const points = normalizePoints(item.points);
    edges.push({
      from,
      to,
      label: clampString(item.label, 40),
      dashed: item.dashed === true,
      color: safeColor(item.color, '#6b7280'),
      points: points.length >= 2 ? points : null,
    });
  }

  return { nodes, edges, steps: normalizeFlowSteps(raw.steps, ids, edges.length) };
}

const GEOMETRY_TYPES = new Set([
  'line',
  'arrow',
  'polyline',
  'polygon',
  'circle',
  'rect',
  'text',
  'point',
  'arc',
  'angle',
]);

function normalizeShapes(raw) {
  if (!Array.isArray(raw)) return [];
  const shapes = [];
  for (const item of raw.slice(0, MAX_SHAPES)) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type;
    if (!GEOMETRY_TYPES.has(type)) continue;
    const color = safeColor(item.color, '#4f7f6a');
    const fill = safeColor(item.fill, 'none');
    const width = Math.min(8, Math.max(0.5, asNumber(item.width, 2)));
    const common = { type, color, fill, width };

    if (type === 'line' || type === 'arrow') {
      const x1 = asNumber(item.x1, NaN);
      const y1 = asNumber(item.y1, NaN);
      const x2 = asNumber(item.x2, NaN);
      const y2 = asNumber(item.y2, NaN);
      if (![x1, y1, x2, y2].every(Number.isFinite)) continue;
      shapes.push({ ...common, x1, y1, x2, y2, dashed: item.dashed === true });
      continue;
    }

    if (type === 'polyline' || type === 'polygon') {
      const points = normalizePoints(item.points);
      if (points.length < (type === 'polygon' ? 3 : 2)) continue;
      shapes.push({ ...common, points, dashed: item.dashed === true });
      continue;
    }

    if (type === 'circle') {
      const cx = asNumber(item.cx, NaN);
      const cy = asNumber(item.cy, NaN);
      const r = asNumber(item.r, NaN);
      if (![cx, cy, r].every(Number.isFinite) || r <= 0) continue;
      shapes.push({ ...common, cx, cy, r });
      continue;
    }

    if (type === 'rect') {
      const x = asNumber(item.x, NaN);
      const y = asNumber(item.y, NaN);
      const w = asNumber(item.w, NaN);
      const h = asNumber(item.h, NaN);
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
      shapes.push({ ...common, x, y, w, h, rx: Math.max(0, asNumber(item.rx, 0)) });
      continue;
    }

    if (type === 'text') {
      const x = asNumber(item.x, NaN);
      const y = asNumber(item.y, NaN);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      shapes.push({
        ...common,
        x,
        y,
        text: clampString(item.text, 120),
        size: Math.min(42, Math.max(10, asNumber(item.size, 16))),
        anchor: ['start', 'middle', 'end'].includes(item.anchor)
          ? item.anchor
          : 'middle',
        weight: item.weight === 'bold' ? 700 : 500,
        rotate: asNumber(item.rotate, 0),
      });
      continue;
    }

    if (type === 'point') {
      const x = asNumber(item.x, NaN);
      const y = asNumber(item.y, NaN);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      shapes.push({
        ...common,
        x,
        y,
        r: Math.min(12, Math.max(2, asNumber(item.r, 4))),
        label: clampString(item.label, 40),
        labelDx: asNumber(item.labelDx, 9),
        labelDy: asNumber(item.labelDy, -9),
      });
      continue;
    }

    if (type === 'arc') {
      const cx = asNumber(item.cx, NaN);
      const cy = asNumber(item.cy, NaN);
      const r = asNumber(item.r, NaN);
      if (![cx, cy, r].every(Number.isFinite) || r <= 0) continue;
      shapes.push({
        ...common,
        cx,
        cy,
        r,
        start: asNumber(item.start, 0),
        end: asNumber(item.end, 90),
        dashed: item.dashed === true,
      });
      continue;
    }

    if (type === 'angle') {
      const x = asNumber(item.x, NaN);
      const y = asNumber(item.y, NaN);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      shapes.push({
        ...common,
        x,
        y,
        r: Math.max(0.1, asNumber(item.r, 0.6)),
        from: asNumber(item.from, 0),
        to: asNumber(item.to, 90),
        square: item.square === true,
        label: clampString(item.label, 30),
      });
    }
  }
  return shapes;
}

export function parseDiagramSpec(source) {
  if (typeof source !== 'string' || !source.trim()) {
    return { ok: false, error: '图形 JSON 为空' };
  }
  let data;
  try {
    data = JSON.parse(source);
  } catch {
    try {
      data = JSON.parse(jsonrepair(source));
    } catch (reason) {
      return {
        ok: false,
        error: `JSON 无法解析：${String(reason?.message || reason).slice(0, 120)}`,
      };
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'JSON 顶层必须是对象' };
  }

  const viewRaw =
    data.view && typeof data.view === 'object' && !Array.isArray(data.view)
      ? data.view
      : {};
  const chart = normalizeChart(data.chart);
  const flow = normalizeFlow(data.flow);
  const shapes = normalizeShapes(data.shapes);

  if (chart && flow) {
    return { ok: false, error: 'chart 和 flow 只能选一个，shapes 可以叠加在 flow 上' };
  }
  if (chart && shapes.length) {
    return { ok: false, error: 'chart 使用自己的坐标轴，不能和 shapes 叠加' };
  }
  if (!chart && !flow && !shapes.length) {
    return { ok: false, error: '没有可画的内容：需要 chart、flow 或 shapes' };
  }

  return {
    ok: true,
    spec: {
      title: clampString(data.title, 100) || null,
      view: {
        x: normalizeDomain(viewRaw.x, [0, 10]),
        y: normalizeDomain(viewRaw.y, [0, 6]),
        grid: viewRaw.grid === true,
        axes: viewRaw.axes === true,
      },
      chart,
      flow,
      shapes,
    },
  };
}