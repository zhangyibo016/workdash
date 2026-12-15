'use client';

/* ```diagram 代码块的渲染器。
 *
 * 三类教学图共用一套声明式 JSON：
 * - chart：柱状图 / 折线图 / 饼图
 * - flow ：流程图、关系图（节点 + 边）
 * - shapes：几何图（线、箭头、圆、多边形、角、文字等）
 *
 * 前端只做 SVG 渲染，不执行代码，也不会访问网络。
 */

import { useEffect, useId, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Maximize2, Minimize2 } from 'lucide-react';
import { parseDiagramSpec, DIAGRAM_PALETTE } from '@/lib/diagram/spec';

const W = 800;
const H = 480;
const CHART = { left: 58, right: 26, top: 44, bottom: 52 };

function safeText(value) {
  return String(value ?? '');
}

function SourceFallback({ source, error }) {
  return (
    <div className="wd-diagram is-error">
      <p className="wd-diagram-error">
        <strong>图形没有渲染：</strong>
        {error}
      </p>
      <pre className="wd-diagram-source">
        <code>{source}</code>
      </pre>
    </div>
  );
}

function SvgText({
  x,
  y,
  text,
  size = 15,
  color = 'currentColor',
  anchor = 'middle',
  weight = 500,
  rotate = 0,
}) {
  const lines = safeText(text).split('\n').slice(0, 4);
  const lineHeight = size * 1.28;
  return (
    <text
      x={x}
      y={y - ((lines.length - 1) * lineHeight) / 2}
      textAnchor={anchor}
      fill={color}
      fontSize={size}
      fontWeight={weight}
      dominantBaseline="middle"
      transform={rotate ? `rotate(${rotate} ${x} ${y})` : undefined}
    >
      {lines.map((line, index) => (
        <tspan key={index} x={x} dy={index === 0 ? 0 : lineHeight}>
          {line}
        </tspan>
      ))}
    </text>
  );
}

function SvgTooltip({ x, y, text }) {
  const width = Math.min(320, Math.max(76, safeText(text).length * 11 + 20));
  const left = Math.min(W - width - 6, Math.max(6, x - width / 2));
  const top = Math.max(6, y - 32);
  return (
    <g transform={`translate(${left} ${top})`} pointerEvents="none">
      <rect width={width} height="23" rx="6" fill="rgba(29,29,31,0.94)" />
      <text
        x={width / 2}
        y="12"
        textAnchor="middle"
        dominantBaseline="middle"
        fill="#fff"
        fontSize="11.5"
        fontWeight="600"
      >
        {text}
      </text>
    </g>
  );
}

function niceStep(span, count = 5) {
  if (!(span > 0)) return 1;
  const rough = span / count;
  const power = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / power;
  const factor = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return factor * power;
}

function niceTicks(min, max, count = 5) {
  let lo = min;
  let hi = max;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { lo: 0, hi: 1, ticks: [0, 1] };
  if (lo === hi) {
    hi = lo + 1;
  }
  const step = niceStep(hi - lo, count);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let value = lo; value <= hi + step * 0.5; value += step) {
    ticks.push(Number(value.toFixed(10)));
  }
  return { lo, hi, ticks };
}

function tickLabel(value) {
  if (Math.abs(value) >= 10000) return `${Math.round(value / 1000)}k`;
  return String(Number(value.toFixed(2)));
}

function createMapper(view) {
  const [x0, x1] = view.x;
  const [y0, y1] = view.y;
  const innerW = W - 56 - 28;
  const innerH = H - 36 - 36;
  const scale = Math.min(innerW / (x1 - x0), innerH / (y1 - y0));
  const offsetX = 56 + (innerW - (x1 - x0) * scale) / 2;
  const offsetY = 36 + (innerH - (y1 - y0) * scale) / 2;
  return {
    scale,
    px: (x) => offsetX + (x - x0) * scale,
    py: (y) => offsetY + (y1 - y) * scale,
  };
}

function Grid({ view, map }) {
  if (!view.grid && !view.axes) return null;
  const [x0, x1] = view.x;
  const [y0, y1] = view.y;
  const step = niceStep(Math.max(x1 - x0, y1 - y0), 8);
  const lines = [];
  if (view.grid) {
    for (let x = Math.ceil(x0 / step) * step; x <= x1 + step * 0.01; x += step) {
      lines.push(
        <line
          key={`gx-${x}`}
          x1={map.px(x)}
          y1={map.py(y0)}
          x2={map.px(x)}
          y2={map.py(y1)}
          stroke="#d2d2d7"
          strokeWidth="0.8"
          opacity="0.55"
        />,
      );
    }
    for (let y = Math.ceil(y0 / step) * step; y <= y1 + step * 0.01; y += step) {
      lines.push(
        <line
          key={`gy-${y}`}
          x1={map.px(x0)}
          y1={map.py(y)}
          x2={map.px(x1)}
          y2={map.py(y)}
          stroke="#d2d2d7"
          strokeWidth="0.8"
          opacity="0.55"
        />,
      );
    }
  }
  if (view.axes) {
    if (y0 <= 0 && y1 >= 0) {
      lines.push(
        <line
          key="axis-x"
          x1={map.px(x0)}
          y1={map.py(0)}
          x2={map.px(x1)}
          y2={map.py(0)}
          stroke="currentColor"
          strokeWidth="1.2"
        />,
      );
    }
    if (x0 <= 0 && x1 >= 0) {
      lines.push(
        <line
          key="axis-y"
          x1={map.px(0)}
          y1={map.py(y0)}
          x2={map.px(0)}
          y2={map.py(y1)}
          stroke="currentColor"
          strokeWidth="1.2"
        />,
      );
    }
  }
  return <g>{lines}</g>;
}

function Chart({ chart }) {
  const [hiddenSeries, setHiddenSeries] = useState(() => new Set());
  const [hover, setHover] = useState(null);
  const left = CHART.left;
  const top = CHART.top;
  const plotW = W - CHART.left - CHART.right;
  const plotH = H - CHART.top - CHART.bottom;
  const bottom = top + plotH;

  if (chart.type === 'pie') {
    return <PieChart chart={chart} left={left} top={top} plotW={plotW} plotH={plotH} />;
  }

  const toggleSeries = (index) => {
    setHiddenSeries((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const visible = chart.series
    .map((item, index) => ({ ...item, seriesIndex: index }))
    .filter((item) => !hiddenSeries.has(item.seriesIndex));
  const values = visible.flatMap((item) => item.values);
  // 柱状图要有 0 基线；折线图不必强行包含 0，否则小幅波动会被压平
  const includeZero = chart.type === 'bar';
  let min = includeZero ? Math.min(0, ...values) : Math.min(...values);
  let max = includeZero ? Math.max(0, ...values) : Math.max(...values);
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    min = 0;
    max = 1;
  }
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const pad = (max - min) * 0.08;
  if (!includeZero || min < 0) min -= pad;
  if (!includeZero || max > 0) max += pad;
  const { lo, hi, ticks } = niceTicks(min, max, 5);
  const y = (value) => bottom - ((value - lo) / (hi - lo)) * plotH;
  const zero = y(Math.max(lo, Math.min(hi, 0)));
  const n = chart.labels.length;
  const band = plotW / n;

  const legend = chart.series.length > 1 ? (
    <g>
      {chart.series.map((item, index) => {
        const x = left + index * 118;
        const off = hiddenSeries.has(index);
        return (
          <g
            key={`legend-${index}`}
            className="wd-diagram-legend-item"
            role="button"
            tabIndex={0}
            aria-label={`${off ? '显示' : '隐藏'}${item.name}`}
            onClick={() => toggleSeries(index)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                toggleSeries(index);
              }
            }}
            opacity={off ? 0.35 : 1}
            style={{ cursor: 'pointer' }}
          >
            <rect x={x} y={10} width="10" height="10" rx="2" fill={item.color} />
            <text x={x + 15} y={15} dominantBaseline="middle" fill="currentColor" fontSize="11.5">
              {item.name.length > 8 ? `${item.name.slice(0, 7)}…` : item.name}
            </text>
          </g>
        );
      })}
    </g>
  ) : null;

  if (!visible.length) {
    return (
      <g>
        <text x={left + plotW / 2} y={top + plotH / 2} textAnchor="middle" fill="currentColor" fontSize="14">
          所有数据已隐藏，点图例恢复
        </text>
        {legend}
      </g>
    );
  }

  const grid = ticks.map((value) => (
    <g key={`yt-${value}`}>
      <line
        x1={left}
        y1={y(value)}
        x2={left + plotW}
        y2={y(value)}
        stroke="currentColor"
        strokeWidth="0.8"
      />
      <text
        x={left - 8}
        y={y(value)}
        textAnchor="end"
        dominantBaseline="middle"
        fill="currentColor"
        fontSize="11"
      >
        {tickLabel(value)}
      </text>
    </g>
  ));

  const xLabels = chart.labels.map((label, index) => (
    <text
      key={`xl-${index}`}
      x={left + band * (index + 0.5)}
      y={bottom + 20}
      textAnchor="middle"
      fill="currentColor"
      fontSize="11"
    >
      {label.length > 10 ? `${label.slice(0, 9)}…` : label}
    </text>
  ));

  const tip = (item, index, value, x, yPos) => {
    const text = `${item.name} · ${chart.labels[index]}：${tickLabel(value)}`;
    setHover({ x, y: yPos, text });
  };

  let body;
  if (chart.type === 'bar') {
    const groupW = band * 0.72;
    const barW = groupW / visible.length;
    body = visible.map((item, visibleIndex) =>
      item.values.map((value, index) => {
        const x = left + band * index + (band - groupW) / 2 + visibleIndex * barW;
        const topY = Math.min(y(value), zero);
        const height = Math.max(1, Math.abs(zero - y(value)));
        return (
          <rect
            key={`bar-${item.seriesIndex}-${index}`}
            x={x + 1}
            y={topY}
            width={Math.max(1, barW - 2)}
            height={height}
            rx="3"
            fill={item.color}
            opacity="0.88"
            onMouseEnter={() => tip(item, index, value, x + barW / 2, topY)}
            onMouseLeave={() => setHover(null)}
          />
        );
      }),
    );
  } else {
    body = visible.map((item) => {
      const points = item.values
        .map((value, index) => `${left + band * (index + 0.5)},${y(value)}`)
        .join(' ');
      return (
        <g key={`line-${item.seriesIndex}`}>
          <polyline
            points={points}
            fill="none"
            stroke={item.color}
            strokeWidth="2.4"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {item.values.map((value, index) => {
            const cx = left + band * (index + 0.5);
            const cy = y(value);
            return (
              <g key={`dot-${item.seriesIndex}-${index}`}>
                <circle cx={cx} cy={cy} r="3.4" fill="#fff" stroke={item.color} strokeWidth="2" pointerEvents="none" />
                <circle
                  cx={cx}
                  cy={cy}
                  r="10"
                  fill="transparent"
                  pointerEvents="all"
                  onMouseEnter={() => tip(item, index, value, cx, cy - 8)}
                  onMouseLeave={() => setHover(null)}
                />
              </g>
            );
          })}
        </g>
      );
    });
  }

  return (
    <g>
      {grid}
      <line x1={left} y1={bottom} x2={left + plotW} y2={bottom} stroke="currentColor" strokeWidth="1.1" />
      <line x1={left} y1={top} x2={left} y2={bottom} stroke="currentColor" strokeWidth="1.1" />
      {xLabels}
      {body}
      {legend}
      {chart.yLabel ? (
        <text
          x={16}
          y={top + plotH / 2}
          textAnchor="middle"
          fill="currentColor"
          fontSize="12"
          transform={`rotate(-90 16 ${top + plotH / 2})`}
        >
          {chart.yLabel}
        </text>
      ) : null}
      {chart.xLabel ? (
        <text x={left + plotW / 2} y={H - 12} textAnchor="middle" fill="currentColor" fontSize="12">
          {chart.xLabel}
        </text>
      ) : null}
      {hover ? <SvgTooltip x={hover.x} y={hover.y} text={hover.text} /> : null}
    </g>
  );
}

function PieChart({ chart, left, top, plotW, plotH }) {
  const [hover, setHover] = useState(null);
  const series = chart.series[0];
  const values = series.values.map((value) => Math.max(0, value));
  const sum = values.reduce((total, value) => total + value, 0);
  if (!(sum > 0)) {
    return (
      <text x={left + plotW / 2} y={top + plotH / 2} textAnchor="middle" fill="currentColor" fontSize="14">
        没有可显示的数据
      </text>
    );
  }
  const cx = left + plotW * 0.36;
  const cy = top + plotH / 2;
  const r = Math.min(plotW * 0.28, plotH * 0.4);
  let angle = -90;
  const slices = values.map((value, index) => {
    const sweep = (value / sum) * 360;
    const start = angle;
    const end = angle + sweep;
    angle = end;
    const startRad = (start * Math.PI) / 180;
    const endRad = (end * Math.PI) / 180;
    const x1 = cx + r * Math.cos(startRad);
    const y1 = cy + r * Math.sin(startRad);
    const x2 = cx + r * Math.cos(endRad);
    const y2 = cy + r * Math.sin(endRad);
    const color = DIAGRAM_PALETTE[index % DIAGRAM_PALETTE.length];
    const large = sweep > 180 ? 1 : 0;
    const path =
      values.length === 1 || sweep >= 359.999
        ? `M ${cx - r} ${cy} A ${r} ${r} 0 1 1 ${cx + r} ${cy} A ${r} ${r} 0 1 1 ${cx - r} ${cy}`
        : `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} Z`;
    const mid = ((start + end) / 2) * (Math.PI / 180);
    return {
      path,
      color,
      percent: (value / sum) * 100,
      labelX: cx + r * 0.62 * Math.cos(mid),
      labelY: cy + r * 0.62 * Math.sin(mid),
    };
  });

  return (
    <g>
      {slices.map((slice, index) => (
        <g key={`slice-${index}`}>
          <path
            d={slice.path}
            fill={slice.color}
            stroke="#fff"
            strokeWidth="2"
            onMouseEnter={() =>
              setHover({
                x: slice.labelX,
                y: slice.labelY,
                text: `${chart.labels[index]}：${tickLabel(values[index])}（${Math.round(slice.percent)}%）`,
              })
            }
            onMouseLeave={() => setHover(null)}
          />
          {slice.percent >= 8 ? (
            <text
              x={slice.labelX}
              y={slice.labelY}
              textAnchor="middle"
              dominantBaseline="middle"
              fill="#fff"
              fontSize="11.5"
              fontWeight="600"
            >
              {Math.round(slice.percent)}%
            </text>
          ) : null}
        </g>
      ))}
      {hover ? <SvgTooltip x={hover.x} y={hover.y} text={hover.text} /> : null}
      <g>
        {(() => {
          // 标签多时压缩行高和字号，保证 20 个分类也不会掉出画布
          const rowHeight = Math.min(
            24,
            Math.max(13, (plotH - 56) / Math.max(1, chart.labels.length)),
          );
          const fontSize = chart.labels.length > 10 ? 10 : 12;
          return chart.labels.map((label, index) => {
            const y = top + 28 + index * rowHeight;
            const short = label.length > 8 ? `${label.slice(0, 7)}…` : label;
            return (
              <g key={`pie-legend-${index}`}>
                <rect
                  x={left + plotW * 0.7}
                  y={y - 8}
                  width="10"
                  height="10"
                  rx="2"
                  fill={DIAGRAM_PALETTE[index % DIAGRAM_PALETTE.length]}
                />
                <text
                  x={left + plotW * 0.7 + 16}
                  y={y}
                  dominantBaseline="middle"
                  fill="currentColor"
                  fontSize={fontSize}
                >
                  {short}（{tickLabel(values[index])}）
                </text>
              </g>
            );
          });
        })()}
      </g>
    </g>
  );
}

function nodeBoundary(node, target, width, height) {
  const dx = target.x - node.x;
  const dy = target.y - node.y;
  if (!dx && !dy) return { x: node.x, y: node.y };
  const hw = width / 2;
  const hh = height / 2;
  let t;
  if (node.shape === 'ellipse') {
    t = 1 / Math.sqrt((dx * dx) / (hw * hw) + (dy * dy) / (hh * hh));
  } else if (node.shape === 'diamond') {
    t = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
  } else {
    t = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
  }
  return { x: node.x + dx * t, y: node.y + dy * t };
}

function Flow({ flow, view, map, uid, activeStep }) {
  const [x0, x1] = view.x;
  const [y0, y1] = view.y;
  const spanX = x1 - x0;
  const spanY = y1 - y0;
  const defaultW = Math.max(0.6, spanX * 0.24);
  const defaultH = Math.max(0.4, spanY * 0.16);

  const nodes = flow.nodes.map((node) => ({
    ...node,
    w: node.w || defaultW,
    h: node.h || defaultH,
  }));
  const byId = new Map(nodes.map((node) => [node.id, node]));

  const arrowColors = [...new Set(flow.edges.map((edge) => edge.color))];
  const markerId = (color) => `${uid}-arrow-${arrowColors.indexOf(color)}`;
  const activeNodes = new Set(activeStep?.nodes || []);
  const activeEdges = new Set(activeStep?.edges || []);
  const dimNodes = activeNodes.size > 0;
  const dimEdges = activeEdges.size > 0;

  const edges = flow.edges.map((edge, index) => {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) return null;
    let points;
    if (edge.points) {
      points = edge.points.map(([x, y]) => [map.px(x), map.py(y)]);
    } else {
      const start = nodeBoundary(from, to, from.w, from.h);
      const end = nodeBoundary(to, from, to.w, to.h);
      points = [
        [map.px(start.x), map.py(start.y)],
        [map.px(end.x), map.py(end.y)],
      ];
    }
    const mid = points[Math.floor((points.length - 1) / 2)];
    const midNext = points[Math.min(points.length - 1, Math.floor((points.length - 1) / 2) + 1)];
    const labelX = (mid[0] + midNext[0]) / 2;
    const labelY = (mid[1] + midNext[1]) / 2;
    const edgeActive = activeEdges.has(index);
    return (
      <g key={`edge-${index}`} opacity={dimEdges && !edgeActive ? 0.22 : 1}>
        <polyline
          points={points.map((point) => point.join(',')).join(' ')}
          fill="none"
          stroke={edge.color}
          strokeWidth={edgeActive ? 3.2 : 1.8}
          strokeDasharray={edge.dashed ? '7 4' : undefined}
          markerEnd={`url(#${markerId(edge.color)})`}
        />
        {edge.label ? (
          <text
            x={labelX}
            y={labelY - 6}
            textAnchor="middle"
            fill={edge.color}
            fontSize="12"
            fontWeight="600"
            stroke="#fff"
            strokeWidth="4"
            paintOrder="stroke"
          >
            {edge.label}
          </text>
        ) : null}
      </g>
    );
  });

  const nodeShapes = nodes.map((node) => {
    const cx = map.px(node.x);
    const cy = map.py(node.y);
    const width = node.w * map.scale;
    const height = node.h * map.scale;
    const hw = width / 2;
    const hh = height / 2;
    const fontSize = Math.max(11, Math.min(19, height * 0.3));
    const nodeActive = activeNodes.has(node.id);
    const nodeDim = dimNodes && !nodeActive;
    const strokeWidth = nodeActive ? 3.2 : 2;
    let shape;
    if (node.shape === 'diamond') {
      shape = (
        <polygon
          points={`${cx},${cy - hh} ${cx + hw},${cy} ${cx},${cy + hh} ${cx - hw},${cy}`}
          fill="#fff"
          stroke={node.color}
          strokeWidth={strokeWidth}
        />
      );
    } else if (node.shape === 'ellipse') {
      shape = (
        <ellipse
          cx={cx}
          cy={cy}
          rx={hw}
          ry={hh}
          fill="#fff"
          stroke={node.color}
          strokeWidth={strokeWidth}
        />
      );
    } else {
      shape = (
        <rect
          x={cx - hw}
          y={cy - hh}
          width={width}
          height={height}
          rx={node.shape === 'round' ? hh : 6}
          fill="#fff"
          stroke={node.color}
          strokeWidth={strokeWidth}
        />
      );
    }
    return (
      <g key={`node-${node.id}`} opacity={nodeDim ? 0.28 : 1}>
        {shape}
        <SvgText
          x={cx}
          y={cy}
          text={node.text}
          size={fontSize}
          color="#1d1d1f"
          anchor="middle"
          weight={600}
        />
      </g>
    );
  });

  return (
    <g>
      {arrowColors.map((color, index) => (
        <defs key={`def-${index}`}>
          <marker
            id={`${uid}-arrow-${index}`}
            markerWidth="9"
            markerHeight="9"
            refX="8"
            refY="4.5"
            orient="auto"
            markerUnits="strokeWidth"
          >
            <path d="M0,0 L9,4.5 L0,9 z" fill={color} />
          </marker>
        </defs>
      ))}
      <Grid view={view} map={map} />
      {edges}
      {nodeShapes}
    </g>
  );
}

function arcPath(map, cx, cy, r, start, end) {
  const startRad = (start * Math.PI) / 180;
  const endRad = (end * Math.PI) / 180;
  const x1 = map.px(cx + r * Math.cos(startRad));
  const y1 = map.py(cy + r * Math.sin(startRad));
  const x2 = map.px(cx + r * Math.cos(endRad));
  const y2 = map.py(cy + r * Math.sin(endRad));
  const delta = end - start;
  const large = Math.abs(delta) > 180 ? 1 : 0;
  const sweep = delta >= 0 ? 0 : 1;
  return `M ${x1} ${y1} A ${r * map.scale} ${r * map.scale} 0 ${large} ${sweep} ${x2} ${y2}`;
}

function Shapes({ shapes, view, map, uid, showGrid = true }) {
  const arrowColors = [...new Set(shapes.filter((item) => item.type === 'arrow').map((item) => item.color))];
  const markerId = (color) => `${uid}-geom-arrow-${arrowColors.indexOf(color)}`;

  return (
    <g>
      {arrowColors.map((color, index) => (
        <defs key={`def-${index}`}>
          <marker
            id={`${uid}-geom-arrow-${index}`}
            markerWidth="9"
            markerHeight="9"
            refX="8"
            refY="4.5"
            orient="auto"
            markerUnits="strokeWidth"
          >
            <path d="M0,0 L9,4.5 L0,9 z" fill={color} />
          </marker>
        </defs>
      ))}
      {showGrid ? <Grid view={view} map={map} /> : null}
      {shapes.map((shape, index) => {
        if (shape.type === 'line' || shape.type === 'arrow') {
          return (
            <line
              key={`line-${index}`}
              x1={map.px(shape.x1)}
              y1={map.py(shape.y1)}
              x2={map.px(shape.x2)}
              y2={map.py(shape.y2)}
              stroke={shape.color}
              strokeWidth={shape.width}
              strokeDasharray={shape.dashed ? '7 4' : undefined}
              markerEnd={shape.type === 'arrow' ? `url(#${markerId(shape.color)})` : undefined}
            />
          );
        }
        if (shape.type === 'polyline' || shape.type === 'polygon') {
          const points = shape.points.map(([x, y]) => `${map.px(x)},${map.py(y)}`).join(' ');
          return shape.type === 'polygon' ? (
            <polygon
              key={`poly-${index}`}
              points={points}
              fill={shape.fill}
              stroke={shape.color}
              strokeWidth={shape.width}
              strokeDasharray={shape.dashed ? '7 4' : undefined}
              strokeLinejoin="round"
            />
          ) : (
            <polyline
              key={`poly-${index}`}
              points={points}
              fill={shape.fill}
              stroke={shape.color}
              strokeWidth={shape.width}
              strokeDasharray={shape.dashed ? '7 4' : undefined}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          );
        }
        if (shape.type === 'circle') {
          return (
            <circle
              key={`circle-${index}`}
              cx={map.px(shape.cx)}
              cy={map.py(shape.cy)}
              r={shape.r * map.scale}
              fill={shape.fill}
              stroke={shape.color}
              strokeWidth={shape.width}
            />
          );
        }
        if (shape.type === 'rect') {
          return (
            <rect
              key={`rect-${index}`}
              x={map.px(shape.x)}
              y={map.py(shape.y + shape.h)}
              width={shape.w * map.scale}
              height={shape.h * map.scale}
              rx={shape.rx * map.scale}
              fill={shape.fill}
              stroke={shape.color}
              strokeWidth={shape.width}
            />
          );
        }
        if (shape.type === 'text') {
          return (
            <SvgText
              key={`text-${index}`}
              x={map.px(shape.x)}
              y={map.py(shape.y)}
              text={shape.text}
              size={shape.size}
              color={shape.color}
              anchor={shape.anchor}
              weight={shape.weight}
              rotate={shape.rotate}
            />
          );
        }
        if (shape.type === 'point') {
          return (
            <g key={`point-${index}`}>
              <circle
                cx={map.px(shape.x)}
                cy={map.py(shape.y)}
                r={shape.r}
                fill="#fff"
                stroke={shape.color}
                strokeWidth="2.2"
              />
              {shape.label ? (
                <text
                  x={map.px(shape.x) + shape.labelDx}
                  y={map.py(shape.y) + shape.labelDy}
                  fill={shape.color}
                  fontSize="13"
                  fontWeight="600"
                  textAnchor="start"
                >
                  {shape.label}
                </text>
              ) : null}
            </g>
          );
        }
        if (shape.type === 'arc') {
          return (
            <path
              key={`arc-${index}`}
              d={arcPath(map, shape.cx, shape.cy, shape.r, shape.start, shape.end)}
              fill="none"
              stroke={shape.color}
              strokeWidth={shape.width}
              strokeDasharray={shape.dashed ? '7 4' : undefined}
            />
          );
        }
        if (shape.type === 'angle') {
          const fromRad = (shape.from * Math.PI) / 180;
          const toRad = (shape.to * Math.PI) / 180;
          let marker = null;
          if (shape.square) {
            const side = shape.r * 0.55;
            const points = [
              [shape.x + side * Math.cos(fromRad), shape.y + side * Math.sin(fromRad)],
              [
                shape.x + side * Math.cos(fromRad) + side * Math.cos(toRad),
                shape.y + side * Math.sin(fromRad) + side * Math.sin(toRad),
              ],
              [shape.x + side * Math.cos(toRad), shape.y + side * Math.sin(toRad)],
            ]
              .map(([x, y]) => `${map.px(x)},${map.py(y)}`)
              .join(' ');
            marker = (
              <polyline
                points={points}
                fill="none"
                stroke={shape.color}
                strokeWidth={shape.width}
              />
            );
          } else {
            marker = (
              <path
                d={arcPath(map, shape.x, shape.y, shape.r, shape.from, shape.to)}
                fill="none"
                stroke={shape.color}
                strokeWidth={shape.width}
              />
            );
          }
          const mid = ((shape.from + shape.to) / 2) * (Math.PI / 180);
          const labelX = shape.x + shape.r * 1.35 * Math.cos(mid);
          const labelY = shape.y + shape.r * 1.35 * Math.sin(mid);
          return (
            <g key={`angle-${index}`}>
              {marker}
              {shape.label ? (
                <text
                  x={map.px(labelX)}
                  y={map.py(labelY)}
                  textAnchor="middle"
                  dominantBaseline="middle"
                  fill={shape.color}
                  fontSize="12"
                  fontWeight="600"
                >
                  {shape.label}
                </text>
              ) : null}
            </g>
          );
        }
        return null;
      })}
    </g>
  );
}

export default function DiagramBlock({ source }) {
  const parsed = useMemo(() => parseDiagramSpec(source), [source]);
  const uid = useId().replace(/:/g, '');
  const [fullscreen, setFullscreen] = useState(false);
  const [flowStep, setFlowStep] = useState(0);

  useEffect(() => {
    if (!fullscreen) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  if (!parsed.ok) {
    return <SourceFallback source={source} error={parsed.error} />;
  }

  const { spec } = parsed;
  const map = createMapper(spec.view);
  const label = spec.chart
    ? '统计图'
    : spec.flow
      ? '流程图'
      : '几何图';
  const steps = spec.flow?.steps || [];
  const safeStep = steps.length ? Math.min(flowStep, steps.length - 1) : 0;
  const activeStep = steps[safeStep] || null;
  const hint = spec.chart
    ? spec.chart.type === 'pie'
      ? '统计图 · 悬停读数'
      : '统计图 · 悬停读数 / 点图例显隐'
    : steps.length
      ? '流程图 · 分步看'
      : label;

  return (
    <div className={`wd-diagram${fullscreen ? ' is-fullscreen' : ''}`}>
      <div className="wd-diagram-head">
        <span className="wd-diagram-title">{spec.title || label}</span>
        <div className="wd-diagram-actions">
          <span className="wd-diagram-hint">{hint}</span>
          <button
            type="button"
            className="wd-diagram-btn"
            onClick={() => setFullscreen((value) => !value)}
            title={fullscreen ? '退出全屏' : '全屏'}
            aria-label={fullscreen ? '退出全屏' : '全屏'}
          >
            {fullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
        </div>
      </div>
      <svg
        className="wd-diagram-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={spec.title || label}
        style={{ color: 'var(--text-secondary)' }}
      >
        {spec.chart ? <Chart chart={spec.chart} /> : null}
        {spec.flow ? (
          <Flow
            flow={spec.flow}
            view={spec.view}
            map={map}
            uid={uid}
            activeStep={activeStep}
          />
        ) : null}
        {!spec.chart && spec.shapes.length ? (
          <Shapes
            shapes={spec.shapes}
            view={spec.view}
            map={map}
            uid={uid}
            showGrid={!spec.flow}
          />
        ) : null}
      </svg>
      {steps.length ? (
        <div className="wd-diagram-stepbar">
          <div className="wd-diagram-stepnav">
            <button
              type="button"
              className="wd-diagram-btn"
              disabled={safeStep === 0}
              onClick={() => setFlowStep(Math.max(0, safeStep - 1))}
              aria-label="上一步"
              title="上一步"
            >
              <ChevronLeft size={16} />
            </button>
            <span className="wd-diagram-stepcount">
              第 {safeStep + 1} / {steps.length} 步
            </span>
            <button
              type="button"
              className="wd-diagram-btn"
              disabled={safeStep >= steps.length - 1}
              onClick={() => setFlowStep(Math.min(steps.length - 1, safeStep + 1))}
              aria-label="下一步"
              title="下一步"
            >
              <ChevronRight size={16} />
            </button>
          </div>
          {activeStep ? (
            <div className="wd-diagram-stepcopy">
              {activeStep.title ? <strong>{activeStep.title}</strong> : null}
              {activeStep.text ? <p>{activeStep.text}</p> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
