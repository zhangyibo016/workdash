'use client';

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Crosshair,
  ExternalLink,
  Loader2,
  Maximize2,
  Minus,
  Network,
  Plus,
  Search,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import NotePreviewDrawer from '@/components/files/NotePreviewDrawer';

const DEFAULT_FOCUS = 'people/zhang-san';
const DEFAULT_LIMIT = 250;

const TYPE_COLORS = {
  person: '#2563eb',
  project: '#7c3aed',
  concept: '#0891b2',
  company: '#059669',
  event: '#ea580c',
  conversation: '#d97706',
  meeting: '#dc2626',
  task: '#ca8a04',
  lesson: '#0d9488',
  source: '#64748b',
  atom: '#94a3b8',
  media: '#8b5cf6',
  note: '#6b7280',
};

const TYPE_LABELS = {
  person: '人物',
  project: '项目',
  concept: '概念',
  company: '公司',
  event: '事件',
  conversation: '对话',
  meeting: '会议',
  task: '任务',
  lesson: '课程',
  source: '来源',
  atom: '记忆原子',
  media: '媒体',
  note: '笔记',
};

const LAYER_META = {
  entity: { label: '实体', hint: '人物、项目、概念' },
  event: { label: '事件', hint: '会议、对话、任务、课程' },
  evidence: { label: '证据', hint: '来源、记忆原子、笔记' },
};

const VIEW_PRESETS = {
  all: {
    label: '全部记忆',
    layers: ['entity', 'event'],
    linkTypes: ['relates_to', 'advises', 'mentions'],
    focus: DEFAULT_FOCUS,
  },
  people: {
    label: '人物',
    layers: ['entity'],
    linkTypes: ['relates_to', 'advises', 'mentions'],
    focus: DEFAULT_FOCUS,
  },
  events: {
    label: '事件',
    layers: ['event'],
    linkTypes: ['mentions', 'advises'],
    focus: '',
  },
  full: {
    label: '完整图谱',
    layers: ['entity', 'event', 'evidence'],
    linkTypes: ['relates_to', 'advises', 'mentions'],
    includeStructural: true,
    focus: '',
    full: true,
  },
};

const RELATION_META = {
  relates_to: { label: '关联', color: '#6366f1' },
  advises: { label: '指导', color: '#0ea5e9' },
  mentions: { label: '提及', color: '#94a3b8' },
};

const SOURCE_OPTIONS = [
  ['all', '全部来源'],
  ['manual', '手动'],
  ['dingtalk-auto', '钉钉自动'],
  ['mentions', '提及'],
  ['markdown', 'Markdown'],
  ['atom-provenance', '原子来源'],
];

function typeColor(type) {
  return TYPE_COLORS[type] || '#64748b';
}

function typeLabel(type) {
  return TYPE_LABELS[type] || type || '未知';
}

function layerLabel(layer) {
  if (layer === 'entity') return '实体层';
  if (layer === 'event') return '事件层';
  if (layer === 'evidence') return '证据层';
  return '未知层';
}

function edgeTypeLabel(type) {
  if (!type) return '结构';
  return RELATION_META[type]?.label || type;
}

function kindLabel(kind) {
  if (kind === 'semantic') return '语义';
  if (kind === 'mention') return '提及';
  if (kind === 'structural') return '结构';
  return kind || '未知';
}

function truncate(value, max = 28) {
  const text = String(value || '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function nodeRadius(node, degree = 0, dense = false) {
  if (dense) {
    return Math.min(6, 2.8 + Math.sqrt(degree || 0) * 0.75);
  }
  const base = node.layer === 'evidence' ? 5 : 7;
  return base + Math.min(11, Math.sqrt(degree || 0) * 2.1);
}

function computeLayout(nodes, edges, width, height, focusSlug, previous) {
  const W = Math.max(360, width || 900);
  const H = Math.max(360, height || 560);
  const cx = W / 2;
  const cy = H / 2;
  const prior = previous || new Map();

  const degree = new Map();
  for (const edge of edges || []) {
    degree.set(edge.from, (degree.get(edge.from) || 0) + (edge.weight || 1));
    degree.set(edge.to, (degree.get(edge.to) || 0) + (edge.weight || 1));
  }

  const n = nodes.length;
  const points = nodes.map((node, index) => {
    const old = prior.get(node.slug);
    const angle = (index / Math.max(1, n)) * Math.PI * 2;
    const radius = Math.min(W, H) * 0.28;
    return {
      slug: node.slug,
      x:
        old?.x ??
        cx + Math.cos(angle) * radius + ((index % 5) - 2) * 7,
      y:
        old?.y ??
        cy + Math.sin(angle) * radius + ((index % 7) - 3) * 6,
      vx: 0,
      vy: 0,
      r: nodeRadius(node, Math.max(node.degree || 0, degree.get(node.slug) || 0)),
    };
  });

  if (n === 1) {
    points[0].x = cx;
    points[0].y = cy;
  }

  const indexBySlug = new Map(points.map((point, index) => [point.slug, index]));

  for (let iteration = 0; iteration < 160; iteration += 1) {
    for (let i = 0; i < points.length; i += 1) {
      for (let j = i + 1; j < points.length; j += 1) {
        const a = points[i];
        const b = points[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) {
          dx = (i - j) * 0.1 + 0.1;
          dy = (j - i) * 0.1 + 0.1;
          d2 = 0.01;
        }
        const dist = Math.sqrt(d2);
        const minDist = a.r + b.r + 10;
        let force = Math.min(24, 2200 / Math.max(d2, 80));
        if (dist < minDist) force += (minDist - dist) * 0.08;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }

    for (const edge of edges || []) {
      const ai = indexBySlug.get(edge.from);
      const bi = indexBySlug.get(edge.to);
      if (ai === undefined || bi === undefined || ai === bi) continue;
      const a = points[ai];
      const b = points[bi];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const desired = 104 + (a.r + b.r) * 1.1;
      const force = (dist - desired) * 0.012;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }

    for (const point of points) {
      point.vx += (cx - point.x) * 0.0016;
      point.vy += (cy - point.y) * 0.0016;
      point.x += point.vx * 0.55;
      point.y += point.vy * 0.55;
      point.vx *= 0.86;
      point.vy *= 0.86;
      point.x = Math.max(34, Math.min(W - 34, point.x));
      point.y = Math.max(34, Math.min(H - 34, point.y));
    }

    if (focusSlug && indexBySlug.has(focusSlug)) {
      const focus = points[indexBySlug.get(focusSlug)];
      focus.x = cx;
      focus.y = cy;
      focus.vx = 0;
      focus.vy = 0;
    }
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  }

  const pad = 62;
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const scale = Math.min((W - pad * 2) / spanX, (H - pad * 2) / spanY, 1.6);
  const offsetX = (W - spanX * scale) / 2 - minX * scale;
  const offsetY = (H - spanY * scale) / 2 - minY * scale;

  const out = new Map();
  for (const point of points) {
    out.set(point.slug, {
      x: point.x * scale + offsetX,
      y: point.y * scale + offsetY,
      r: point.r,
    });
  }
  return out;
}

const FULL_TYPE_ORDER = [
  'person',
  'project',
  'company',
  'concept',
  'meeting',
  'event',
  'task',
  'lesson',
  'conversation',
  'note',
  'source',
  'atom',
  'media',
];

function computeFullLayout(nodes, edges, width, height) {
  const W = Math.max(360, width || 900);
  const H = Math.max(360, height || 560);
  const pad = 42;
  const degree = new Map();
  for (const edge of edges || []) {
    degree.set(edge.from, (degree.get(edge.from) || 0) + (edge.weight || 1));
    degree.set(edge.to, (degree.get(edge.to) || 0) + (edge.weight || 1));
  }

  const groups = new Map();
  for (const node of nodes) {
    const key = `${node.layer}:${node.type}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  const rank = (node) => {
    const index = FULL_TYPE_ORDER.indexOf(node.type);
    return index === -1 ? FULL_TYPE_ORDER.length : index;
  };
  const ordered = [...groups.values()]
    .map((group) => {
      group.sort(
        (a, b) =>
          (degree.get(b.slug) || 0) - (degree.get(a.slug) || 0) ||
          String(a.title).localeCompare(String(b.title)),
      );
      return group;
    })
    .sort((a, b) => rank(a[0]) - rank(b[0]));

  const clusters = ordered.map((group) => ({
    group,
    type: group[0].type,
    label: typeLabel(group[0].type),
    count: group.length,
    r: Math.sqrt(group.length) * 6.2 + 10,
    x: 0,
    y: 0,
  }));

  // Pack type clusters as bubbles. The large evidence groups go first so the
  // small entity groups can settle between them instead of being pushed away.
  const packOrder = [...clusters].sort((a, b) => b.r - a.r);
  const placed = [];
  for (const item of packOrder) {
    let best = { x: 0, y: 0 };
    for (let step = 0; step < 20000; step += 1) {
      const angle = step * 2.399963229728653;
      const distance = 7.5 * Math.sqrt(step);
      const x = Math.cos(angle) * distance;
      const y = Math.sin(angle) * distance;
      const free = placed.every(
        (other) =>
          Math.hypot(x - other.x, y - other.y) >= item.r + other.r + 12,
      );
      if (free) {
        best = { x, y };
        break;
      }
    }
    item.x = best.x;
    item.y = best.y;
    placed.push(item);
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const item of clusters) {
    minX = Math.min(minX, item.x - item.r);
    maxX = Math.max(maxX, item.x + item.r);
    minY = Math.min(minY, item.y - item.r);
    maxY = Math.max(maxY, item.y + item.r);
  }
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const scale = Math.min(
    (W - pad * 2) / spanX,
    (H - pad * 2) / spanY,
    1.4,
  );
  const offsetX = (W - spanX * scale) / 2 - minX * scale;
  const offsetY = (H - spanY * scale) / 2 - minY * scale;

  const out = new Map();
  const clusterMeta = [];
  for (const item of clusters) {
    const cx = item.x * scale + offsetX;
    const cy = item.y * scale + offsetY;
    const radius = item.r * scale;
    const seed = (item.type.charCodeAt(0) || 1) * 0.61;
    item.group.forEach((node, index) => {
      const t = (index + 0.5) / item.count;
      const angle = index * 2.399963229728653 + seed;
      const distance = radius * Math.sqrt(t) * 0.96;
      out.set(node.slug, {
        x: cx + Math.cos(angle) * distance,
        y: cy + Math.sin(angle) * distance,
        r: nodeRadius(
          node,
          Math.max(node.degree || 0, degree.get(node.slug) || 0),
          true,
        ),
      });
    });
    clusterMeta.push({
      type: item.type,
      label: item.label,
      count: item.count,
      x: cx,
      y: cy,
      r: radius,
      color: typeColor(item.type),
    });
  }
  return { positions: out, clusters: clusterMeta };
}

function Chip({ active, onClick, children, title }) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={cn(
        'rounded-full border px-2.5 py-1 text-left text-[11px] font-semibold transition',
        active
          ? 'border-[var(--primary)] bg-[color-mix(in_srgb,var(--primary)_10%,transparent)] text-[var(--primary)]'
          : 'border-[var(--btn-outline-border)] text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]',
      )}
    >
      {children}
    </button>
  );
}

function SectionLabel({ children, hint }) {
  return (
    <div className="mb-1.5 flex items-baseline justify-between gap-2">
      <span className="text-[10px] font-bold uppercase tracking-[0.12em] text-[var(--text-tertiary)]">
        {children}
      </span>
      {hint && (
        <span className="text-[10px] text-[var(--text-tertiary)]">{hint}</span>
      )}
    </div>
  );
}

function NodeBadge({ type }) {
  return (
    <Badge variant="secondary" className="gap-1.5">
      <span
        className="h-1.5 w-1.5 rounded-full"
        style={{ backgroundColor: typeColor(type) }}
      />
      {typeLabel(type)}
    </Badge>
  );
}

export default function MemoryGraphBrowser() {
  const [view, setView] = useState('all');
  const [full, setFull] = useState(false);
  const [layers, setLayers] = useState(VIEW_PRESETS.all.layers);
  const [linkTypes, setLinkTypes] = useState(VIEW_PRESETS.all.linkTypes);
  const [includeStructural, setIncludeStructural] = useState(false);
  const [source, setSource] = useState('all');
  const [depth, setDepth] = useState(1);
  const [focus, setFocus] = useState(DEFAULT_FOCUS);
  const [focusInput, setFocusInput] = useState(DEFAULT_FOCUS);
  const [q, setQ] = useState('');
  const [data, setData] = useState({
    nodes: [],
    edges: [],
    meta: { nodeCount: 0, edgeCount: 0 },
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState(null);
  const [hovered, setHovered] = useState(null);
  const [previewPath, setPreviewPath] = useState(null);
  const [size, setSize] = useState({ width: 900, height: 560 });
  const [positions, setPositions] = useState(new Map());
  const [clusters, setClusters] = useState([]);
  const [transform, setTransform] = useState({ x: 0, y: 0, k: 1 });
  const [dragging, setDragging] = useState(false);

  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const positionsRef = useRef(new Map());
  const suppressClickRef = useRef(false);
  const seqRef = useRef(0);
  const dragRef = useRef(null);

  const layersKey = layers.join(',');
  const linkTypesKey = linkTypes.join(',');

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return undefined;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      setSize({
        width: Math.max(360, Math.round(rect.width)),
        height: Math.max(420, Math.round(rect.height)),
      });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const seq = (seqRef.current += 1);
    const params = new URLSearchParams();
    if (full) {
      params.set('full', '1');
    } else {
      if (focus) params.set('focus', focus);
      else if (q) params.set('q', q);
      params.set('depth', String(depth));
      params.set('limit', String(DEFAULT_LIMIT));
    }
    params.set('layers', layersKey);
    params.set('linkTypes', linkTypesKey);
    if (includeStructural) params.set('includeStructural', '1');
    if (source !== 'all') params.set('sources', source);

    setLoading(true);
    setError(null);

    fetch(`/api/gbrain/graph?${params.toString()}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload?.error || '图谱查询失败');
        if (payload?.meta?.error) throw new Error(payload.meta.error);
        if (seq !== seqRef.current) return;
        setData(payload);
      })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        if (seq === seqRef.current) {
          setError(err.message || '图谱查询失败');
          setData({ nodes: [], edges: [], meta: { nodeCount: 0, edgeCount: 0 } });
        }
      })
      .finally(() => {
        if (seq === seqRef.current) setLoading(false);
      });

    return () => controller.abort();
  }, [full, focus, q, depth, layersKey, linkTypesKey, includeStructural, source]);

  useEffect(() => {
    if (data.nodes.length > 600) {
      const layout = computeFullLayout(
        data.nodes,
        data.edges,
        size.width,
        size.height,
      );
      setPositions(layout.positions);
      setClusters(layout.clusters);
      return;
    }
    setClusters([]);
    const next = computeLayout(
      data.nodes,
      data.edges,
      size.width,
      size.height,
      data.meta?.focus,
      positionsRef.current,
    );
    positionsRef.current = next;
    setPositions(next);
  }, [data, size.width, size.height]);

  useEffect(() => {
    setSelected((current) =>
      current && data.nodes.some((node) => node.slug === current) ? current : null,
    );
    setSelectedEdgeId((current) =>
      current && data.edges.some((edge) => edge.id === current) ? current : null,
    );
  }, [data]);

  const nodesBySlug = useMemo(
    () => new Map(data.nodes.map((node) => [node.slug, node])),
    [data.nodes],
  );

  const selectedNode = selected ? nodesBySlug.get(selected) : null;
  const selectedEdge = selectedEdgeId
    ? data.edges.find((edge) => edge.id === selectedEdgeId)
    : null;
  const activeSlug = selected || hovered;
  const neighbors = useMemo(() => {
    const out = new Set();
    if (!activeSlug) return out;
    out.add(activeSlug);
    for (const edge of data.edges) {
      if (edge.from === activeSlug) out.add(edge.to);
      if (edge.to === activeSlug) out.add(edge.from);
    }
    return out;
  }, [activeSlug, data.edges]);

  const applyView = useCallback((nextView) => {
    const preset = VIEW_PRESETS[nextView];
    if (!preset) return;
    setView(nextView);
    setFull(Boolean(preset.full));
    setLayers(preset.layers);
    setLinkTypes(preset.linkTypes);
    setIncludeStructural(Boolean(preset.includeStructural));
    setFocus(preset.focus);
    setFocusInput(preset.focus);
    setQ('');
    setSelected(null);
    setSelectedEdgeId(null);
    setTransform({ x: 0, y: 0, k: 1 });
  }, []);

  const toggleLayer = (layer) => {
    setView('custom');
    setLayers((current) =>
      current.includes(layer)
        ? current.filter((item) => item !== layer)
        : [...current, layer],
    );
  };

  const toggleLinkType = (type) => {
    setLinkTypes((current) =>
      current.includes(type)
        ? current.filter((item) => item !== type)
        : [...current, type],
    );
  };

  const submitSearch = (event) => {
    event.preventDefault();
    const value = focusInput.trim();
    setFull(false);
    setView('custom');
    setSelected(null);
    setSelectedEdgeId(null);
    setTransform({ x: 0, y: 0, k: 1 });
    if (!value) {
      setFocus('');
      setQ('');
      return;
    }
    if (value.includes('/')) {
      setQ('');
      setFocus(value);
    } else {
      setFocus('');
      setQ(value);
    }
  };

  const clearFocus = () => {
    setFull(false);
    setView('custom');
    setFocus('');
    setFocusInput('');
    setQ('');
    setSelected(null);
    setSelectedEdgeId(null);
    setTransform({ x: 0, y: 0, k: 1 });
  };

  const focusNode = (slug) => {
    setFull(false);
    setView('custom');
    setFocus(slug);
    setFocusInput(slug);
    setQ('');
    setSelected(null);
    setSelectedEdgeId(null);
  };

  const openNode = (node) => {
    if (node?.path) setPreviewPath(node.path);
  };

  const zoomBy = (factor) => {
    setTransform((current) => ({
      ...current,
      k: Math.max(0.35, Math.min(3, current.k * factor)),
    }));
  };

  const handleWheel = (event) => {
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    const factor = event.deltaY < 0 ? 1.1 : 0.9;
    setTransform((current) => {
      const k = Math.max(0.35, Math.min(3, current.k * factor));
      const ratio = k / current.k;
      return {
        k,
        x: mx - (mx - current.x) * ratio,
        y: my - (my - current.y) * ratio,
      };
    });
  };

  const handlePointerDown = (event) => {
    if (event.button !== 0) return;
    if (event.target.closest?.('[data-node]')) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: transform.x,
      originY: transform.y,
      moved: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };

  const handlePointerMove = (event) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    setTransform((current) => ({
      ...current,
      x: drag.originX + dx,
      y: drag.originY + dy,
    }));
  };

  const handlePointerUp = () => {
    dragRef.current = null;
    setDragging(false);
  };

  const connectionRows = useMemo(() => {
    if (!selectedNode) return [];
    return data.edges
      .filter(
        (edge) => edge.from === selectedNode.slug || edge.to === selectedNode.slug,
      )
      .map((edge) => {
        const otherSlug =
          edge.from === selectedNode.slug ? edge.to : edge.from;
        return {
          edge,
          other: nodesBySlug.get(otherSlug),
          otherSlug,
        };
      })
      .sort((a, b) => (b.edge.weight || 1) - (a.edge.weight || 1))
      .slice(0, 40);
  }, [data.edges, nodesBySlug, selectedNode]);

  const meta = data.meta || {};
  const hasGraph = data.nodes.length > 0;
  const dense = data.nodes.length > 600;

  const hitTestNode = useCallback(
    (clientX, clientY) => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      const wx = (mx - transform.x) / transform.k;
      const wy = (my - transform.y) / transform.k;
      let best = null;
      let bestDistance = Infinity;
      for (const node of data.nodes) {
        const point = positions.get(node.slug);
        if (!point) continue;
        const dx = point.x - wx;
        const dy = point.y - wy;
        const distance = dx * dx + dy * dy;
        const radius = point.r + Math.max(5, 8 / transform.k);
        if (distance <= radius * radius && distance < bestDistance) {
          best = node;
          bestDistance = distance;
        }
      }
      return best;
    },
    [data.nodes, positions, transform.k, transform.x, transform.y],
  );

  useEffect(() => {
    if (!dense) return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = size.width;
    const H = size.height;
    const pixelWidth = Math.round(W * dpr);
    const pixelHeight = Math.round(H * dpr);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    ctx.translate(transform.x, transform.y);
    ctx.scale(transform.k, transform.k);

    for (const edge of data.edges) {
      const from = positions.get(edge.from);
      const to = positions.get(edge.to);
      if (!from || !to) continue;
      const isActive =
        activeSlug && (edge.from === activeSlug || edge.to === activeSlug);
      const color =
        edge.kind === 'structural'
          ? '#94a3b8'
          : RELATION_META[edge.type]?.color ||
            (edge.kind === 'mention' ? '#94a3b8' : '#6366f1');
      ctx.globalAlpha = isActive ? 0.65 : activeSlug ? 0.04 : 0.14;
      ctx.strokeStyle = color;
      ctx.lineWidth = isActive ? 1.2 : 0.5;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
    }

    for (const node of data.nodes) {
      const point = positions.get(node.slug);
      if (!point) continue;
      const isSelected = selected === node.slug;
      const isNeighbor = !activeSlug || neighbors.has(node.slug);
      ctx.globalAlpha = isNeighbor ? 1 : 0.2;
      ctx.fillStyle = typeColor(node.type);
      ctx.beginPath();
      ctx.arc(point.x, point.y, point.r + (isSelected ? 2 : 0), 0, Math.PI * 2);
      ctx.fill();
      if (isSelected) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = Math.max(1.2, 2 / transform.k);
        ctx.stroke();
      }
    }

    ctx.restore();

    for (const cluster of clusters) {
      if (cluster.count < 15) continue;
      const sx = cluster.x * transform.k + transform.x;
      const sy =
        cluster.y * transform.k +
        transform.y -
        cluster.r * transform.k -
        8;
      if (sx < -80 || sx > W + 80 || sy < -20 || sy > H + 20) continue;
      const label = `${cluster.label} ${cluster.count}`;
      ctx.font =
        '600 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
      const width = ctx.measureText(label).width;
      ctx.globalAlpha = 1;
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillRect(sx - width / 2 - 6, sy - 8, width + 12, 17);
      ctx.strokeStyle = cluster.color;
      ctx.lineWidth = 1;
      ctx.strokeRect(sx - width / 2 - 5.5, sy - 7.5, width + 11, 16);
      ctx.fillStyle = '#334155';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, sx, sy + 0.5);
      ctx.textAlign = 'start';
      ctx.textBaseline = 'alphabetic';
    }

    const focusSlug = hovered || selected;
    if (focusSlug) {
      const node = nodesBySlug.get(focusSlug);
      const point = positions.get(focusSlug);
      if (node && point) {
        const sx = point.x * transform.k + transform.x;
        const sy = point.y * transform.k + transform.y;
        const label = truncate(node.title, 30);
        ctx.font =
          '600 11px ui-sans-serif, system-ui, -apple-system, sans-serif';
        const width = ctx.measureText(label).width;
        ctx.globalAlpha = 1;
        ctx.fillStyle = 'rgba(255,255,255,0.94)';
        ctx.fillRect(sx + 9, sy - 10, width + 12, 20);
        ctx.strokeStyle = 'rgba(100,116,139,0.35)';
        ctx.lineWidth = 1;
        ctx.strokeRect(sx + 9.5, sy - 9.5, width + 11, 19);
        ctx.fillStyle = '#334155';
        ctx.fillText(label, sx + 15, sy + 4);
      }
    }
    ctx.globalAlpha = 1;
    return undefined;
  }, [
    activeSlug,
    clusters,
    data.edges,
    data.nodes,
    dense,
    hovered,
    neighbors,
    nodesBySlug,
    positions,
    selected,
    size.height,
    size.width,
    transform.k,
    transform.x,
    transform.y,
  ]);

  const handleCanvasPointerMove = (event) => {
    const drag = dragRef.current;
    if (drag) {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) > 3) drag.moved = true;
      setTransform((current) => ({
        ...current,
        x: drag.originX + dx,
        y: drag.originY + dy,
      }));
      return;
    }
    const node = hitTestNode(event.clientX, event.clientY);
    const next = node?.slug || null;
    if (next !== hovered) setHovered(next);
  };

  const handleCanvasPointerUp = () => {
    if (dragRef.current?.moved) suppressClickRef.current = true;
    dragRef.current = null;
    setDragging(false);
  };

  const handleCanvasClick = (event) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    const node = hitTestNode(event.clientX, event.clientY);
    if (node) {
      setSelectedEdgeId(null);
      setSelected(node.slug);
    } else {
      setSelected(null);
      setSelectedEdgeId(null);
    }
  };

  const handleCanvasDoubleClick = (event) => {
    const node = hitTestNode(event.clientX, event.clientY);
    if (node) focusNode(node.slug);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex flex-wrap items-center gap-1 rounded-xl bg-[var(--surface-container-low)] p-1">
          {Object.entries(VIEW_PRESETS).map(([key, preset]) => (
            <button
              key={key}
              type="button"
              onClick={() => applyView(key)}
              className={cn(
                'rounded-lg px-3 py-1.5 text-xs font-semibold transition',
                view === key
                  ? 'bg-[var(--surface-card)] text-[var(--primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)]',
              )}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <form onSubmit={submitSearch} className="flex min-w-0 flex-1 gap-2 xl:max-w-xl">
          <div className="relative min-w-0 flex-1">
            <Search
              size={14}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]"
            />
            <Input
              value={focusInput}
              onChange={(event) => setFocusInput(event.target.value)}
              placeholder="搜索并聚焦页面：名称或 slug…"
              className="pl-8"
              aria-label="搜索并聚焦记忆图谱页面"
            />
          </div>
          <Button type="submit" size="sm" variant="secondary">
            聚焦
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={clearFocus}>
            总览
          </Button>
        </form>
      </div>

      <div className="grid gap-3 lg:grid-cols-[210px_minmax(0,1fr)_310px]">
        <aside className="flex flex-col gap-4 rounded-xl border border-[var(--btn-outline-border)] bg-[var(--surface-card)] p-3">
          <div>
            <SectionLabel>层级</SectionLabel>
            <div className="flex flex-col gap-1.5">
              {Object.entries(LAYER_META).map(([key, item]) => (
                <label
                  key={key}
                  className="flex cursor-pointer items-start gap-2 rounded-lg px-1 py-0.5 text-xs text-[var(--text-secondary)]"
                  title={item.hint}
                >
                  <input
                    type="checkbox"
                    checked={layers.includes(key)}
                    onChange={() => toggleLayer(key)}
                    className="mt-0.5 accent-[var(--primary)]"
                  />
                  <span>
                    <span className="font-semibold text-[var(--text-primary)]">
                      {item.label}
                    </span>
                    <span className="block text-[10px] text-[var(--text-tertiary)]">
                      {item.hint}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div>
            <SectionLabel>关系</SectionLabel>
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(RELATION_META).map(([key, item]) => (
                <Chip
                  key={key}
                  active={linkTypes.includes(key)}
                  onClick={() => toggleLinkType(key)}
                  title={`切换${item.label}`}
                >
                  <span
                    className="mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle"
                    style={{ backgroundColor: item.color }}
                  />
                  {item.label}
                </Chip>
              ))}
            </div>
            <label className="mt-2 flex cursor-pointer items-start gap-2 text-[11px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={includeStructural}
                onChange={(event) => setIncludeStructural(event.target.checked)}
                className="mt-0.5 accent-[var(--primary)]"
              />
              <span>
                <span className="font-semibold text-[var(--text-primary)]">
                  结构边
                </span>
                <span className="block text-[10px] text-[var(--text-tertiary)]">
                  来源 → 抽取出的记忆
                </span>
              </span>
            </label>
          </div>

          <div>
            <SectionLabel>深度</SectionLabel>
            <div className="flex gap-1.5">
              {[1, 2].map((value) => (
                <Chip
                  key={value}
                  active={depth === value}
                  onClick={() => setDepth(value)}
                >
                  {value} 跳
                </Chip>
              ))}
            </div>
            {depth > 1 && (
              <p className="mt-1.5 text-[10px] text-[var(--text-tertiary)]">
                两跳会变密；图谱最多显示 {DEFAULT_LIMIT}{' '}
                个节点。
              </p>
            )}
          </div>

          <div>
            <SectionLabel>来源</SectionLabel>
            <select
              value={source}
              onChange={(event) => setSource(event.target.value)}
              className="w-full rounded-lg border border-[var(--btn-outline-border)] bg-[var(--surface-card)] px-2 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--primary)]"
            >
              {SOURCE_OPTIONS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          {full && !loading && (
            <div className="rounded-lg border border-[var(--primary)]/25 bg-[color-mix(in_srgb,var(--primary)_8%,transparent)] p-2 text-[10px] leading-relaxed text-[var(--text-secondary)]">
              完整模式：已加载 {meta.nodeCount || 0} 个节点、{meta.edgeCount || 0}{' '}
              条连线，没有节点或边数上限。
              <span className="mt-1 block text-[var(--text-tertiary)]">
                滚轮缩放，拖动平移；点击节点查看详情，双击聚焦。
              </span>
            </div>
          )}

          {!full && meta.truncated && (
            <div className="rounded-lg border border-[var(--status-todo)]/30 bg-[color-mix(in_srgb,var(--status-todo)_10%,transparent)] p-2 text-[10px] leading-relaxed text-[var(--text-secondary)]">
              图谱已在 {meta.nodeCount || DEFAULT_LIMIT} 个节点处截断。缩小聚焦范围或关闭一层，可以看到更多内容。
            </div>
          )}
        </aside>

        <div
          ref={containerRef}
          className="relative min-h-[540px] overflow-hidden rounded-xl border border-[var(--btn-outline-border)] bg-[var(--surface-card)]"
          style={{
            backgroundImage:
              'radial-gradient(circle at 1px 1px, rgba(100,116,139,0.16) 1px, transparent 0)',
            backgroundSize: '22px 22px',
          }}
        >
          <div className="pointer-events-none absolute left-3 top-3 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--btn-outline-border)] bg-[color-mix(in_srgb,var(--surface-card)_88%,transparent)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] backdrop-blur">
            <Network size={13} className="text-[var(--primary)]" />
            <span className="font-semibold text-[var(--text-primary)]">
              {meta.full
                ? '完整图谱'
                : meta.focus
                  ? truncate(meta.focus, 34)
                  : '总览'}
            </span>
            <span>·</span>
            <span>{meta.nodeCount || 0} 个节点</span>
            <span>·</span>
            <span>{meta.edgeCount || 0} 条连线</span>
            {loading && <Loader2 size={12} className="animate-spin" />}
          </div>

          <div className="absolute bottom-3 left-3 z-10 flex flex-wrap gap-2 rounded-lg border border-[var(--btn-outline-border)] bg-[color-mix(in_srgb,var(--surface-card)_88%,transparent)] px-2.5 py-1.5 text-[10px] text-[var(--text-secondary)] backdrop-blur">
            {Object.entries(RELATION_META).map(([key, item]) => (
              <span key={key} className="inline-flex items-center gap-1">
                <span
                  className="inline-block h-0.5 w-4 rounded"
                  style={{ backgroundColor: item.color }}
                />
                {item.label}
              </span>
            ))}
          </div>

          <div className="absolute bottom-3 right-3 z-10 flex items-center gap-1 rounded-lg border border-[var(--btn-outline-border)] bg-[color-mix(in_srgb,var(--surface-card)_88%,transparent)] p-1 backdrop-blur">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              onClick={() => zoomBy(1.2)}
              title="放大"
            >
              <Plus size={14} />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              onClick={() => zoomBy(0.8)}
              title="缩小"
            >
              <Minus size={14} />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              onClick={() => setTransform({ x: 0, y: 0, k: 1 })}
              title="适配画布"
            >
              <Maximize2 size={13} />
            </Button>
          </div>

          {error ? (
            <div className="flex h-full min-h-[540px] flex-col items-center justify-center gap-2 p-8 text-center">
              <Network size={24} className="text-[var(--text-tertiary)]" />
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                记忆图谱暂不可用
              </p>
              <p className="max-w-md text-xs text-[var(--text-secondary)]">
                {error}
              </p>
            </div>
          ) : !hasGraph && loading ? (
            <div className="flex h-full min-h-[540px] items-center justify-center gap-2 text-sm text-[var(--text-secondary)]">
              <Loader2 size={18} className="animate-spin" />
              正在加载图谱…
            </div>
          ) : !hasGraph ? (
            <div className="flex h-full min-h-[540px] flex-col items-center justify-center gap-2 p-8 text-center">
              <Network size={24} className="text-[var(--text-tertiary)]" />
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                没有符合筛选条件的图谱
              </p>
              <p className="max-w-md text-xs text-[var(--text-secondary)]">
                试试更宽的层级、其他关系类型，或清除聚焦查看总览。
              </p>
              {meta.focusMissing && (
                <p className="text-[11px] text-[var(--text-tertiary)]">
                  没有找到“{meta.query || meta.focus}”。
                </p>
              )}
            </div>
          ) : dense ? (
            <canvas
              ref={canvasRef}
              className={cn(
                'block h-full min-h-[540px] w-full touch-none select-none',
                dragging ? 'cursor-grabbing' : 'cursor-grab',
              )}
              onWheel={handleWheel}
              onPointerDown={handlePointerDown}
              onPointerMove={handleCanvasPointerMove}
              onPointerUp={handleCanvasPointerUp}
              onPointerCancel={handleCanvasPointerUp}
              onPointerLeave={() => {
                handleCanvasPointerUp();
                setHovered(null);
              }}
              onClick={handleCanvasClick}
              onDoubleClick={handleCanvasDoubleClick}
              role="img"
              aria-label="GBrain 完整记忆图谱"
            />
          ) : (
            <svg
              className={cn(
                'h-full min-h-[540px] w-full touch-none select-none',
                dragging ? 'cursor-grabbing' : 'cursor-grab',
              )}
              onWheel={handleWheel}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onClick={(event) => {
                if (event.target === event.currentTarget) {
                  setSelected(null);
                  setSelectedEdgeId(null);
                }
              }}
              role="img"
              aria-label="GBrain 记忆图谱"
            >
              <g
                transform={`translate(${transform.x} ${transform.y}) scale(${transform.k})`}
              >
                {data.edges.map((edge) => {
                  const from = positions.get(edge.from);
                  const to = positions.get(edge.to);
                  if (!from || !to) return null;
                  const isActive =
                    activeSlug &&
                    (edge.from === activeSlug || edge.to === activeSlug);
                  const isEdgeSelected = selectedEdgeId === edge.id;
                  const color =
                    edge.kind === 'structural'
                      ? '#94a3b8'
                      : RELATION_META[edge.type]?.color ||
                        (edge.kind === 'mention' ? '#94a3b8' : '#6366f1');
                  const opacity = dense
                    ? isEdgeSelected
                      ? 1
                      : isActive
                        ? 0.65
                        : activeSlug
                          ? 0.05
                          : 0.16
                    : isEdgeSelected
                      ? 1
                      : isActive
                        ? 0.9
                        : activeSlug
                          ? 0.08
                          : 0.34;
                  const width = dense
                    ? isEdgeSelected
                      ? 1.8
                      : isActive
                        ? 1.1
                        : 0.55
                    : 1 + Math.min(3.5, Math.log2((edge.weight || 1) + 1));
                  if (dense) {
                    return (
                      <line
                        key={edge.id}
                        x1={from.x}
                        y1={from.y}
                        x2={to.x}
                        y2={to.y}
                        stroke={color}
                        strokeWidth={width}
                        strokeOpacity={opacity}
                        strokeDasharray={
                          edge.kind === 'structural' ? '3 4' : undefined
                        }
                        style={{ cursor: 'pointer' }}
                        pointerEvents="stroke"
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelected(null);
                          setSelectedEdgeId(edge.id);
                        }}
                      />
                    );
                  }
                  return (
                    <g key={edge.id}>
                      <line
                        x1={from.x}
                        y1={from.y}
                        x2={to.x}
                        y2={to.y}
                        stroke="transparent"
                        strokeWidth={14}
                        style={{ cursor: 'pointer' }}
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelected(null);
                          setSelectedEdgeId(edge.id);
                        }}
                      />
                      <line
                        x1={from.x}
                        y1={from.y}
                        x2={to.x}
                        y2={to.y}
                        stroke={color}
                        strokeWidth={isEdgeSelected ? width + 1 : width}
                        strokeOpacity={opacity}
                        strokeDasharray={
                          edge.kind === 'structural' ? '4 4' : undefined
                        }
                        pointerEvents="none"
                      />
                    </g>
                  );
                })}

                {data.nodes.map((node) => {
                  const point = positions.get(node.slug);
                  if (!point) return null;
                  const isSelected = selected === node.slug;
                  const isNeighbor = !activeSlug || neighbors.has(node.slug);
                  const showLabel =
                    !dense &&
                    (data.nodes.length <= 80 ||
                      isSelected ||
                      (activeSlug && neighbors.has(node.slug)));
                  if (dense) {
                    return (
                      <circle
                        key={node.slug}
                        data-node={node.slug}
                        cx={point.x}
                        cy={point.y}
                        r={point.r + (isSelected ? 3 : 0)}
                        fill={typeColor(node.type)}
                        stroke={
                          isSelected
                            ? 'var(--primary)'
                            : 'var(--surface-card)'
                        }
                        strokeWidth={isSelected ? 2 : 0.8}
                        opacity={isNeighbor ? 1 : 0.2}
                        style={{ cursor: 'pointer' }}
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelectedEdgeId(null);
                          setSelected(node.slug);
                        }}
                        onDoubleClick={(event) => {
                          event.stopPropagation();
                          focusNode(node.slug);
                        }}
                        onPointerEnter={() => setHovered(node.slug)}
                        onPointerLeave={() => setHovered(null)}
                      >
                        <title>
                          {node.title} · {typeLabel(node.type)}
                        </title>
                      </circle>
                    );
                  }
                  return (
                    <g
                      key={node.slug}
                      data-node={node.slug}
                      transform={`translate(${point.x} ${point.y})`}
                      onClick={(event) => {
                        event.stopPropagation();
                        setSelectedEdgeId(null);
                        setSelected(node.slug);
                      }}
                      onDoubleClick={(event) => {
                        event.stopPropagation();
                        focusNode(node.slug);
                      }}
                      onPointerEnter={() => setHovered(node.slug)}
                      onPointerLeave={() => setHovered(null)}
                      style={{ cursor: 'pointer' }}
                      opacity={isNeighbor ? 1 : 0.24}
                    >
                      <title>
                        {node.title} · {typeLabel(node.type)}
                        {node.summary ? ` · ${node.summary}` : ''}
                      </title>
                      <circle
                        r={point.r + (isSelected ? 4 : 0)}
                        fill={typeColor(node.type)}
                        stroke={
                          isSelected
                            ? 'var(--primary)'
                            : 'var(--surface-card)'
                        }
                        strokeWidth={isSelected ? 2.5 : 1.5}
                      />
                      {showLabel && (
                        <text
                          y={point.r + 14}
                          textAnchor="middle"
                          fontSize={10}
                          fontWeight={isSelected ? 700 : 500}
                          fill="var(--text-secondary)"
                          pointerEvents="none"
                        >
                          {truncate(node.title, 22)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            </svg>
          )}
        </div>

        <aside className="flex min-h-[300px] flex-col rounded-xl border border-[var(--btn-outline-border)] bg-[var(--surface-card)] p-3">
          {selectedEdge ? (
            <EdgeInspector
              edge={selectedEdge}
              nodesBySlug={nodesBySlug}
              onSelectNode={(slug) => {
                setSelectedEdgeId(null);
                setSelected(slug);
              }}
              onFocusNode={focusNode}
            />
          ) : selectedNode ? (
            <NodeInspector
              node={selectedNode}
              connections={connectionRows}
              onSelectNode={(slug) => {
                setSelectedEdgeId(null);
                setSelected(slug);
              }}
              onFocus={focusNode}
              onOpen={openNode}
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
              <Crosshair size={20} className="text-[var(--text-tertiary)]" />
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                选择一个节点
              </p>
              <p className="max-w-[240px] text-xs text-[var(--text-secondary)]">
                点击任意记忆节点，查看类型、摘要和周边连接。双击可重新居中。
              </p>
              <div className="mt-2 flex flex-wrap justify-center gap-1.5">
                {['person', 'event', 'project', 'task', 'source'].map((type) => (
                  <span
                    key={type}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--btn-outline-border)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]"
                  >
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: typeColor(type) }}
                    />
                    {typeLabel(type)}
                  </span>
                ))}
              </div>
            </div>
          )}
        </aside>
      </div>

      {previewPath && (
        <NotePreviewDrawer
          filepath={previewPath}
          onClose={() => setPreviewPath(null)}
        />
      )}
    </div>
  );
}

function NodeInspector({ node, connections, onSelectNode, onFocus, onOpen }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-[var(--btn-outline-border)] pb-3">
        <div className="mb-1 flex items-start justify-between gap-2">
          <h3 className="min-w-0 text-sm font-semibold leading-snug text-[var(--text-primary)]">
            {node.title}
          </h3>
          <NodeBadge type={node.type} />
        </div>
        <p className="text-[11px] text-[var(--text-tertiary)]">
          {layerLabel(node.layer)}
          {node.updatedAt
            ? ` · ${new Date(node.updatedAt).toLocaleDateString()}`
            : ''}
        </p>
        {node.path && (
          <p className="mt-1 break-all text-[10px] text-[var(--text-tertiary)]">
            {node.path}
          </p>
        )}
      </div>

      <div className="space-y-2 py-3">
        {(node.summary || node.role || node.subject) && (
          <div className="rounded-lg bg-[var(--surface-container-low)] p-2.5 text-xs leading-relaxed text-[var(--text-secondary)]">
            {node.summary || node.role}
            {node.subject && (
              <span className="mt-1 block text-[10px] text-[var(--text-tertiary)]">
                {node.subject}
              </span>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-1.5">
          {node.path && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => onOpen(node)}
            >
              <ExternalLink size={13} />
              打开笔记
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => onFocus(node.slug)}>
            <Crosshair size={13} />
            聚焦此处
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto border-t border-[var(--btn-outline-border)] pt-3">
        <SectionLabel hint={`${connections.length}`}>连接</SectionLabel>
        {connections.length === 0 ? (
          <p className="py-4 text-xs text-[var(--text-tertiary)]">
            当前筛选条件下没有可见连接。
          </p>
        ) : (
          <div className="space-y-1">
            {connections.map(({ edge, other, otherSlug }) => (
              <button
                key={edge.id}
                type="button"
                onClick={() => onSelectNode(otherSlug)}
                className="flex w-full items-start gap-2 rounded-lg p-1.5 text-left transition hover:bg-[var(--surface-container-low)]"
              >
                <span
                  className="mt-1 h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: typeColor(other?.type) }}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {other?.title || otherSlug}
                    </span>
                    <span className="shrink-0 text-[10px] text-[var(--text-tertiary)]">
                      {edgeTypeLabel(edge.type)}
                    </span>
                  </span>
                  <span className="block truncate text-[10px] text-[var(--text-tertiary)]">
                    {edge.context || edge.source || '无上下文'}
                    {edge.weight > 1 ? ` · ×${edge.weight}` : ''}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function EdgeInspector({ edge, nodesBySlug, onSelectNode, onFocusNode }) {
  const from = nodesBySlug.get(edge.from);
  const to = nodesBySlug.get(edge.to);
  return (
    <div className="flex flex-col gap-3">
      <div className="border-b border-[var(--btn-outline-border)] pb-3">
        <div className="mb-1 flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
            连接详情
          </h3>
          <Badge variant="secondary">{edgeTypeLabel(edge.type)}</Badge>
        </div>
        <p className="text-[11px] text-[var(--text-tertiary)]">
          {kindLabel(edge.kind)} · 权重 {edge.weight}
          {edge.source ? ` · ${edge.source}` : ''}
        </p>
      </div>

      <div className="space-y-2 text-xs">
        <button
          type="button"
          onClick={() => onSelectNode(edge.from)}
          className="flex w-full items-center gap-2 rounded-lg p-1.5 text-left hover:bg-[var(--surface-container-low)]"
        >
          <span
            className="h-2 w-2 rounded-full"
            style={{ backgroundColor: typeColor(from?.type) }}
          />
          <span className="min-w-0 flex-1 truncate font-semibold text-[var(--text-primary)]">
            {from?.title || edge.from}
          </span>
        </button>
        <div className="pl-3 text-[10px] uppercase tracking-wider text-[var(--text-tertiary)]">
          {edgeTypeLabel(edge.type)} →
        </div>
        <button
          type="button"
          onClick={() => onSelectNode(edge.to)}
          className="flex w-full items-center gap-2 rounded-lg p-1.5 text-left hover:bg-[var(--surface-container-low)]"
        >
          <span
            className="h-2 w-2 rounded-full"
            style={{ backgroundColor: typeColor(to?.type) }}
          />
          <span className="min-w-0 flex-1 truncate font-semibold text-[var(--text-primary)]">
            {to?.title || edge.to}
          </span>
        </button>
      </div>

      <div className="rounded-lg bg-[var(--surface-container-low)] p-2.5 text-xs leading-relaxed text-[var(--text-secondary)]">
        {edge.context || '这条连线没有记录上下文。'}
      </div>

      <div className="flex flex-wrap gap-1.5">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => onFocusNode(edge.from)}
        >
          聚焦来源
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => onFocusNode(edge.to)}
        >
          聚焦目标
        </Button>
      </div>
    </div>
  );
}