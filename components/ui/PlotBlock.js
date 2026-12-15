'use client';

/* ```plot 代码块的渲染器。
 *
 * 模型输出一份声明式 JSON（表达式 + 参数 + 视窗），这里用
 * function-plot 画成交互式坐标图：滚轮缩放、拖动平移、滑块实时
 * 重算、图例显隐、全屏。浏览器里没有 Python、没有 kernel，
 * 所以一条消息里的图可以一直保持可交互，也不会拖慢首屏
 * （function-plot 在组件挂载后才动态加载）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Eye,
  EyeOff,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
} from 'lucide-react';
import { initialParamValues, parsePlotSpec } from '@/lib/plot/spec';

const MIN_CHART_HEIGHT = 240;
const MAX_CHART_HEIGHT = 420;

function chartHeight(width) {
  return Math.round(
    Math.min(MAX_CHART_HEIGHT, Math.max(MIN_CHART_HEIGHT, width * 0.58)),
  );
}

function decimalsFor(step) {
  if (!(step > 0)) return 0;
  const decimals = Math.ceil(-Math.log10(step));
  return Math.min(3, Math.max(0, decimals));
}

function formatValue(value, step) {
  return Number(value).toFixed(decimalsFor(step));
}

/** 特殊点坐标：最多 3 位小数，去掉多余的 0；精确值（π/2 等）由 coord 提供。 */
function formatCoordNumber(value) {
  if (!Number.isFinite(value)) return '';
  const rounded = Math.round(value * 1000) / 1000;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

/** 把 π 的简单倍数写成 π / 2π / π/2 / 3π/2；不像 π 的值返回 null。 */
function piFraction(value) {
  if (!Number.isFinite(value)) return null;
  if (Math.abs(value) < 1e-9) return '0';
  for (const denominator of [1, 2, 3, 4, 6, 8, 12]) {
    const numerator = (value / Math.PI) * denominator;
    const rounded = Math.round(numerator);
    if (Math.abs(numerator - rounded) > 3e-3 || Math.abs(rounded) > 99) continue;
    const sign = rounded < 0 ? '−' : '';
    const abs = Math.abs(rounded);
    const top = abs === 1 ? 'π' : `${abs}π`;
    return denominator === 1 ? `${sign}${top}` : `${sign}${top}/${denominator}`;
  }
  return null;
}

/** 横坐标优先用 π 写法，普通数字保持简洁小数。 */
function formatX(value) {
  return piFraction(value) ?? formatCoordNumber(value);
}

function pointLabelText(point) {
  const coord =
    point.coord || `(${formatX(point.x)}, ${formatCoordNumber(point.y)})`;
  if (!point.label) return coord;
  // 模型可能把坐标直接写进 label（如「顶点 (3, 1)」），避免重复追加
  if (/[（(][^()（）]*[,，][^()（）]*[)）]/.test(point.label)) return point.label;
  return `${point.label} ${coord}`;
}

/** 没写 view.y 时，按初始参数采样估一个合适的纵轴范围。 */
function autoYDomain(evalBuiltIn, spec, values) {
  if (typeof evalBuiltIn !== 'function') return [-10, 10];
  const [x0, x1] = spec.view.x;
  let min = Infinity;
  let max = -Infinity;
  for (const expression of spec.expressions) {
    const meta = { fn: expression.fn, scope: values };
    for (let i = 0; i <= 200; i += 1) {
      const x = x0 + ((x1 - x0) * i) / 200;
      try {
        const y = evalBuiltIn(meta, 'fn', { x });
        if (Number.isFinite(y)) {
          if (y < min) min = y;
          if (y > max) max = y;
        }
      } catch {
        // 单点求值失败（例如 tan 的渐近线）不影响整体范围
      }
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [-10, 10];
  if (max - min < 1e-9) return [min - 5, max + 5];
  const pad = (max - min) * 0.15;
  let lo = min - pad;
  let hi = max + pad;
  if (hi - lo > 400) {
    const mid = (lo + hi) / 2;
    lo = mid - 200;
    hi = mid + 200;
  }
  return [lo, hi];
}

function buildExpressionDatum(expression, values) {
  return {
    fn: expression.fn,
    graphType: 'polyline',
    fnType: 'linear',
    nSamples: 480,
    color: expression.color,
    scope: { ...values },
    attr: {
      'stroke-width': 2.2,
      ...(expression.dashed ? { 'stroke-dasharray': '7,4' } : null),
    },
  };
}

function buildExtraDatums(spec) {
  const datums = [];
  spec.points.forEach((point, index) => {
    datums.push({
      points: [[point.x, point.y]],
      // function-plot 重绘时用 `fn || r || x || text` 做 d3 join 的 key。
      // 散点没有 fn，多个点的 key 都是 undefined，拖动/缩放重绘时
      // 同一个 g.graph 会被复用，另一个变成没人管的孤儿节点——旧圆点
      // 就留在图上。给每个散点一个唯一 key，join 才能正确退出。
      fn: `point-${index}`,
      fnType: 'points',
      graphType: 'scatter',
      color: point.color || '#4f7f6a',
      attr: { r: 5, 'stroke-width': 2 },
    });
    // 特殊点只画圆点，不常驻标注：数值由 hover 吸附时显示。
  });
  return datums;
}

/* 兜底清理：function-plot 的 build() 只对 svg 做 data join，不会删除
   多余的 svg。若同一宿主意外跑出两个实例（热更新、浏览器把上一帧的
   节点留在树上），拖动时只有一个实例跟着重绘，另一个就冻成「残影」。
   每次重绘后只保留当前 chart 的 svg，并去掉多余的 canvas。 */
function pruneStaleChartNodes(host, chart) {
  if (!host) return;
  const active = chart?.root?.node?.();
  if (!active) return;
  for (const svg of host.querySelectorAll('svg.function-plot')) {
    if (svg !== active) svg.remove();
  }
  const canvases = active.querySelectorAll('g.canvas');
  for (let i = 1; i < canvases.length; i += 1) canvases[i].remove();
}

/* 视窗是 π 的整数倍（如 [-π, 2π]）时，把 x 轴刻度改成 π/2、π、3π/2 这种精确写法。
   function-plot 不暴露 tickValues，只能在建图后重设 d3 轴，再重新 call 一次。 */
function applyPiTicks(host, chart) {
  const axis = chart?.meta?.xAxis;
  const xScale = chart?.meta?.xScale;
  if (!host || !axis || !xScale) return;
  const domain = xScale.domain?.();
  if (!domain) return;
  const [x0, x1] = domain;
  const span = Math.abs(x1 - x0);
  if (!(span > 0)) return;

  let step = Math.PI / 2;
  if (span > 8 * Math.PI) step = 2 * Math.PI;
  else if (span > 4 * Math.PI) step = Math.PI;

  const start = Math.ceil((x0 - 1e-9) / step);
  const end = Math.floor((x1 + 1e-9) / step);
  const ticks = [];
  for (let i = start; i <= end; i += 1) ticks.push(i * step);

  const current = axis.tickValues?.() || [];
  const same =
    current.length === ticks.length &&
    current.every((value, index) => Math.abs(value - ticks[index]) < 1e-9);
  if (same) return;

  axis
    .tickValues(ticks)
    .tickFormat((value) => piFraction(value) ?? formatCoordNumber(value));
  try {
    chart.root.select('.x.axis').call(axis);
  } catch {
    // 轴还没画出来时忽略，下一次 MutationObserver 会再试
  }
}

function formatPiTickText(host) {
  const axis = host?.querySelector('svg.function-plot .x.axis');
  if (!axis) return;
  for (const tick of axis.querySelectorAll('.tick')) {
    const value = Number(tick.__data__);
    const label = piFraction(value);
    if (!label) continue;
    const text = tick.querySelector('text');
    if (text && text.textContent !== label) text.textContent = label;
  }
}

/* WebKit 在 SVG 内容连续变化时，偶尔只重绘被判定为脏的瓦片，上一帧的
   曲线会留在没刷新的区域。同步 hidden → 读布局 → 恢复（不会真的闪，
   浏览器不会在 JS 执行中间绘制）可以强制整块图层重新栅格化。 */
function nudgeRepaint(host) {
  const svg = host?.querySelector('svg.function-plot');
  if (!svg) return;
  const prev = svg.style.visibility;
  svg.style.visibility = 'hidden';
  void svg.getBoundingClientRect();
  svg.style.visibility = prev;
}

function decorateAxes(host, chart, piMode) {
  if (!host) return;
  pruneStaleChartNodes(host, chart);
  if (piMode) {
    applyPiTicks(host, chart);
    formatPiTickText(host);
  }
  declutterTicks(host);
}

/* 窄屏上 d3 仍会生成 15 个 x 刻度，标签会挤成「−4−3−2…」。
   按实际像素间距隔一个藏一个；缩放后 function-plot 会重建刻度，
   由 MutationObserver 再次触发。 */
function declutterTicks(host) {
  const svg = host?.querySelector('svg.function-plot');
  if (!svg) return;
  for (const axis of svg.querySelectorAll('.axis')) {
    const ticks = [...axis.querySelectorAll('.tick')];
    if (ticks.length < 3) continue;
    const first = ticks[0].getBoundingClientRect();
    const last = ticks[ticks.length - 1].getBoundingClientRect();
    const horizontal = axis.classList.contains('x');
    const span = horizontal
      ? Math.abs(last.left - first.left)
      : Math.abs(last.top - first.top);
    const spacing = span / (ticks.length - 1);
    const minSpacing = horizontal ? 34 : 22;
    if (!(spacing > 0) || spacing >= minSpacing) {
      ticks.forEach((tick) => {
        tick.style.visibility = '';
      });
      continue;
    }
    const step = Math.max(1, Math.ceil(minSpacing / spacing));
    ticks.forEach((tick, index) => {
      tick.style.visibility = index % step === 0 ? '' : 'hidden';
    });
  }
}

function SourceFallback({ source, error }) {
  return (
    <div className="wd-plot is-error">
      <p className="wd-plot-error">
        <strong>图表没有渲染：</strong>
        {error}
      </p>
      <pre className="wd-plot-source">
        <code>{source}</code>
      </pre>
    </div>
  );
}

export default function PlotBlock({ source }) {
  const parsed = useMemo(() => parsePlotSpec(source), [source]);
  const spec = parsed.ok ? parsed.spec : null;

  const hostRef = useRef(null);
  const chartRef = useRef(null);
  const optionsRef = useRef(null);
  const exprDatumsRef = useRef([]);
  const extraDatumsRef = useRef([]);
  const initialViewRef = useRef(null);
  const fullscreenRef = useRef(false);
  const defaultsRef = useRef({});
  const initialHiddenRef = useRef([]);

  const [values, setValues] = useState({});
  const [hidden, setHidden] = useState([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [hover, setHover] = useState(null);
  const piModeRef = useRef(false);

  fullscreenRef.current = fullscreen;

  /* 1. 建图：只在 spec 变化时执行一次；function-plot 动态加载。 */
  useEffect(() => {
    if (!spec) return undefined;
    let cancelled = false;
    let detachHover = null;
    const host = hostRef.current;
    if (!host) return undefined;
    setReady(false);
    setError(null);
    setHover(null);

    const initialValues = initialParamValues(spec);
    const initialHidden = spec.expressions.map((item) => item.hidden);

    import('function-plot')
      .then((module) => {
        if (cancelled) return;
        const functionPlot =
          typeof module.default === 'function' ? module.default : module;
        const evalBuiltIn =
          module.EvalBuiltIn ||
          functionPlot.EvalBuiltIn ||
          functionPlot.$eval?.builtIn;

        const width = Math.max(260, Math.round(host.clientWidth || 640));
        const height = fullscreenRef.current
          ? Math.max(320, window.innerHeight - 240)
          : chartHeight(width);
        const yDomain = spec.view.y || autoYDomain(evalBuiltIn, spec, initialValues);

        const expressionDatums = spec.expressions.map((expression) =>
          buildExpressionDatum(expression, initialValues),
        );
        const extraDatums = buildExtraDatums(spec);

        const options = {
          target: host,
          width,
          height,
          grid: spec.view.grid,
          xAxis: {
            domain: [...spec.view.x],
            label: spec.xLabel || undefined,
          },
          yAxis: {
            domain: [...yDomain],
            label: spec.yLabel || undefined,
          },
          annotations: spec.annotations.map((annotation) => ({
            x: annotation.x,
            y: annotation.y,
            text: annotation.text,
          })),
          data: [
            ...expressionDatums.filter((_, index) => !initialHidden[index]),
            ...extraDatums,
          ],
        };

        const piMode = Boolean(
          piFraction(spec.view.x[0]) && piFraction(spec.view.x[1]),
        );
        piModeRef.current = piMode;

        host.innerHTML = '';
        const chart = functionPlot(options);
        decorateAxes(host, chart, piMode);
        nudgeRepaint(host);

        /* 悬停读数：跟随鼠标显示曲线上最近点的坐标；靠近特殊点时自动吸附。 */
        const onMove = ({ x, y }) => {
          const meta = chart.meta;
          if (!meta?.xScale || !meta?.yScale) return;
          const xScale = meta.xScale;
          const yScale = meta.yScale;
          const margin = meta.margin || { left: 0, top: 0 };
          const px = xScale(x);
          const py = yScale(y);

          let snapped = null;
          let bestDistance = 18;
          for (const point of spec.points) {
            const distance = Math.hypot(
              xScale(point.x) - px,
              yScale(point.y) - py,
            );
            if (distance < bestDistance) {
              bestDistance = distance;
              snapped = point;
            }
          }
          if (snapped) {
            setHover({
              left: margin.left + xScale(snapped.x),
              top: margin.top + yScale(snapped.y),
              text: pointLabelText(snapped),
              snapped: true,
            });
            return;
          }

          let bestY = null;
          let bestDistanceY = Infinity;
          for (const datum of chart.options.data) {
            if (datum.graphType !== 'polyline' || datum.skipTip) continue;
            let candidateY;
            try {
              candidateY = evalBuiltIn(datum, 'fn', { x });
            } catch {
              continue;
            }
            if (!Number.isFinite(candidateY)) continue;
            const distance = Math.abs(yScale(candidateY) - py);
            if (distance < bestDistanceY) {
              bestDistanceY = distance;
              bestY = candidateY;
            }
          }
          if (bestY === null) {
            setHover(null);
            return;
          }
          setHover({
            left: margin.left + px,
            top: margin.top + yScale(bestY),
            text: `(${formatX(x)}, ${formatCoordNumber(bestY)})`,
            snapped: false,
          });
        };
        const onLeave = () => setHover(null);
        chart.on('mousemove', onMove);
        host.addEventListener('mouseleave', onLeave);
        let zoomFrame = 0;
        let settleTimer = 0;
        const onZoom = () => {
          cancelAnimationFrame(zoomFrame);
          zoomFrame = requestAnimationFrame(() =>
            decorateAxes(host, chart, piModeRef.current),
          );
          // 拖动/缩放停下来后做一次整层重绘，清掉 WebKit 可能留下的旧瓦片。
          clearTimeout(settleTimer);
          settleTimer = setTimeout(() => {
            decorateAxes(host, chart, piModeRef.current);
            nudgeRepaint(host);
          }, 180);
        };
        chart.on('zoom', onZoom);
        detachHover = () => {
          chart.off('mousemove', onMove);
          chart.off('zoom', onZoom);
          cancelAnimationFrame(zoomFrame);
          clearTimeout(settleTimer);
          host.removeEventListener('mouseleave', onLeave);
        };

        chartRef.current = chart;
        optionsRef.current = options;
        exprDatumsRef.current = expressionDatums;
        extraDatumsRef.current = extraDatums;
        initialViewRef.current = {
          x: [...spec.view.x],
          y: [...yDomain],
        };
        defaultsRef.current = initialValues;
        initialHiddenRef.current = initialHidden;

        setValues(initialValues);
        setHidden(initialHidden);
        setReady(true);
      })
      .catch((reason) => {
        if (cancelled) return;
        setError(
          `绘图库加载失败（${String(reason?.message || reason).slice(0, 100)}）`,
        );
      });

    return () => {
      cancelled = true;
      detachHover?.();
      chartRef.current = null;
      optionsRef.current = null;
      if (host) host.innerHTML = '';
    };
  }, [spec]);

  /* 2. 滑块 / 图例变化：复用同一个 chart 实例，只重算数据。 */
  useEffect(() => {
    if (!ready) return;
    const chart = chartRef.current;
    const options = optionsRef.current;
    if (!chart || !options) return;
    setHover(null);
    for (const datum of exprDatumsRef.current) {
      Object.assign(datum.scope, values);
    }
    options.data = [
      ...exprDatumsRef.current.filter((_, index) => !hidden[index]),
      ...extraDatumsRef.current,
    ];
    try {
      chart.build();
      decorateAxes(hostRef.current, chart, piModeRef.current);
    } catch (reason) {
      setError(
        `表达式无法计算（${String(reason?.message || reason).slice(0, 100)}）`,
      );
    }
  }, [values, hidden, ready, spec]);

  /* 3. 自适应宽度 + 全屏切换。 */
  useEffect(() => {
    if (!ready) return undefined;
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return undefined;
    let frame = 0;
    const applySize = () => {
      const chart = chartRef.current;
      const options = optionsRef.current;
      if (!chart || !options || !host) return;
      const width = Math.max(260, Math.round(host.clientWidth || 0));
      const height = fullscreenRef.current
        ? Math.max(320, window.innerHeight - 240)
        : chartHeight(width);
      if (
        Math.abs(width - options.width) < 8 &&
        Math.abs(height - options.height) < 8
      ) {
        return;
      }
      options.width = width;
      options.height = height;
      try {
        chart.build();
        decorateAxes(host, chart, piModeRef.current);
      } catch {
        // 尺寸变化失败不值得把整张图换成错误态
      }
    };
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(applySize);
    });
    observer.observe(host);

    // 缩放后 function-plot 会重建刻度，重建完再按宽度决定是否隔位隐藏
    let mutationFrame = 0;
    const mutationObserver = new MutationObserver(() => {
      cancelAnimationFrame(mutationFrame);
      mutationFrame = requestAnimationFrame(() =>
        decorateAxes(host, chartRef.current, piModeRef.current),
      );
    });
    const svg = host.querySelector('svg.function-plot');
    if (svg) mutationObserver.observe(svg, { childList: true, subtree: true });

    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(mutationFrame);
      observer.disconnect();
      mutationObserver.disconnect();
    };
  }, [ready]);

  /* 4. 参数动画（可选）：播放 / 暂停。 */
  useEffect(() => {
    if (!playing || !spec?.animate) return undefined;
    const { param, from, to, duration, loop } = spec.animate;
    let frame = 0;
    let started = 0;
    let lastPaint = 0;
    let alive = true;

    const tick = (now) => {
      if (!alive) return;
      if (!started) started = now;
      const elapsed = now - started;
      const progress = Math.min(1, elapsed / duration);
      const wave = loop ? (elapsed % duration) / duration : progress;
      const next = from + (to - from) * wave;
      if (now - lastPaint > 40) {
        lastPaint = now;
        setValues((previous) =>
          Math.abs(previous[param] - next) < 1e-4
            ? previous
            : { ...previous, [param]: next },
        );
      }
      if (!loop && progress >= 1) {
        setPlaying(false);
        return;
      }
      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
    };
  }, [playing, spec]);

  const handleReset = useCallback(() => {
    if (!spec) return;
    setPlaying(false);
    setHover(null);
    setValues(defaultsRef.current);
    setHidden(initialHiddenRef.current);
    const chart = chartRef.current;
    const options = optionsRef.current;
    const initialView = initialViewRef.current;
    if (chart && options && initialView) {
      options.xAxis.domain = [...initialView.x];
      options.yAxis.domain = [...initialView.y];
      try {
        chart.build();
        decorateAxes(hostRef.current, chart, piModeRef.current);
      } catch {
        // 忽略：下一次交互会再尝试
      }
    }
  }, [spec]);

  if (!parsed.ok) {
    return <SourceFallback source={source} error={parsed.error} />;
  }

  const animate = spec.animate;

  return (
    <div className={`wd-plot${fullscreen ? ' is-fullscreen' : ''}`}>
      <div className="wd-plot-head">
        <div className="wd-plot-heading">
          <span className="wd-plot-title">{spec.title || '函数图像'}</span>
          <span className="wd-plot-hint">悬停读数 · 滚轮缩放 · 拖动平移</span>
        </div>
        <div className="wd-plot-actions">
          {animate ? (
            <button
              type="button"
              className="wd-plot-btn"
              onClick={() => setPlaying((value) => !value)}
              title={playing ? '暂停' : '播放参数动画'}
              aria-label={playing ? '暂停' : '播放参数动画'}
            >
              {playing ? <Pause size={15} /> : <Play size={15} />}
            </button>
          ) : null}
          <button
            type="button"
            className="wd-plot-btn"
            onClick={handleReset}
            title="重置视图和参数"
            aria-label="重置视图和参数"
          >
            <RotateCcw size={15} />
          </button>
          <button
            type="button"
            className="wd-plot-btn"
            onClick={() => setFullscreen((value) => !value)}
            title={fullscreen ? '退出全屏' : '全屏'}
            aria-label={fullscreen ? '退出全屏' : '全屏'}
          >
            {fullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
        </div>
      </div>

      <div className="wd-plot-canvas">
        <div className="wd-plot-chart" ref={hostRef} />
        {hover ? (
          <>
            <span
              className="wd-plot-crosshair is-v"
              style={{ left: `${hover.left}px` }}
            />
            <span
              className="wd-plot-crosshair is-h"
              style={{ top: `${hover.top}px` }}
            />
            <span
              className={`wd-plot-hover-dot${hover.snapped ? ' is-snapped' : ''}`}
              style={{ left: `${hover.left}px`, top: `${hover.top}px` }}
            />
            <span
              className={`wd-plot-tooltip${hover.snapped ? ' is-snapped' : ''}`}
              style={{ left: `${hover.left}px`, top: `${hover.top}px` }}
            >
              {hover.text}
            </span>
          </>
        ) : null}
      </div>

      {!ready && !error ? (
        <p className="wd-plot-loading">正在绘制…</p>
      ) : null}
      {error ? <p className="wd-plot-error">{error}</p> : null}

      {spec.params.length ? (
        <div className="wd-plot-params">
          {spec.params.map((param) => (
            <label className="wd-plot-param" key={param.name}>
              <span className="wd-plot-param-label">
                {param.label}
                <b>{formatValue(values[param.name] ?? param.value, param.step)}</b>
              </span>
              <input
                type="range"
                min={param.min}
                max={param.max}
                step={param.step}
                value={values[param.name] ?? param.value}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setPlaying(false);
                  setValues((previous) => ({ ...previous, [param.name]: next }));
                }}
              />
            </label>
          ))}
        </div>
      ) : null}

      {spec.expressions.length > 1 ? (
        <ul className="wd-plot-legend">
          {spec.expressions.map((expression, index) => (
            <li key={`${expression.fn}-${index}`}>
              <button
                type="button"
                className={`wd-plot-legend-item${hidden[index] ? ' is-off' : ''}`}
                onClick={() =>
                  setHidden((previous) =>
                    previous.map((value, i) => (i === index ? !value : value)),
                  )
                }
                title={hidden[index] ? '显示这条曲线' : '隐藏这条曲线'}
              >
                <span
                  className="wd-plot-swatch"
                  style={{ background: expression.color }}
                />
                <span className="wd-plot-legend-label">{expression.label}</span>
                {hidden[index] ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
