'use client';

import { useEffect, useMemo, useState } from 'react';

/**
 * 删除时的粒子爆发 —— 纯视觉，不负责真实删除。
 *
 * 调用方在元素被删前取到它的包围盒传进来，组件从这个包围盒里"炸"出一大圈
 * 主题色粒子：体积更大、射程更远、带外发光，并叠一圈扩散冲击环和一次心闪。
 * 真实状态删除和覆盖层的清除时机由调用方用 setTimeout 控制，保证动画跑完。
 *
 * 粒子颜色跟随当前主题：读 --accent（深色=银白，米黄浅色=暖棕），而不是
 * 写死某个色值 —— 主题切换后删东西的观感跟着变。系统「减少动态」开启时
 * 不渲染任何粒子。
 *
 * 粒子参数不在渲染期生成（react-compiler 拦 `Math.random()`），由 effect
 * 派发一帧后再画，晚一个 rAF，父层覆盖时长足够覆盖。
 */
function buildParticles(rect, count) {
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  return Array.from({ length: count }, (_, i) => {
    // 方向错开半格，避免 i/count 等分时出现规整的放射线。
    const angle = (i / count) * Math.PI * 2 + Math.random() * 1.2;
    const dist = 70 + Math.random() * 110; // 射程 70–180px，明显掷出去
    const size = 4 + Math.random() * 5; // 4–9px，占比更高、更醒目
    return {
      id: i,
      x: cx + (Math.random() - 0.5) * rect.width * 0.55,
      y: cy + (Math.random() - 0.5) * rect.height * 0.55,
      dx: Math.cos(angle) * dist,
      dy: Math.sin(angle) * dist,
      size,
      rot: (Math.random() - 0.5) * 260,
      dur: 640 + Math.random() * 340, // 640–980ms
      ds: 0.08 + Math.random() * 0.28,
      opacity: 0.7 + Math.random() * 0.3, // 整体更亮
      glow: Math.random() > 0.35, // 约六成粒子叠两层外发光
    };
  });
}

export default function ParticleDissolve({ rect, color = '#d4d4d4', count = 60 }) {
  const prefersReduced = useMemo(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    [],
  );
  const [particles, setParticles] = useState(null);

  useEffect(() => {
    if (!rect || prefersReduced) {
      setParticles(null);
      return;
    }
    setParticles(buildParticles(rect, count));
  }, [rect, count, prefersReduced]);

  if (!rect || prefersReduced || !particles) return null;

  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const ringSize = Math.max(rect.width, rect.height, 40) + 160;
  const flashSize = Math.max(rect.width, rect.height, 60) + 120;

  return (
    <div className="pointer-events-none fixed inset-0 z-[60]" aria-hidden>
      {/* 心闪 + 冲击环：从包围盒中心扩开，先给「啪」的一下 */}
      <span
        className="particle-flash"
        style={{
          left: cx,
          top: cy,
          width: flashSize,
          height: flashSize,
          ['--pr-glow']: `color-mix(in srgb, ${color} 85%, white)`,
        }}
      />
      <span
        className="particle-ring"
        style={{
          left: cx,
          top: cy,
          width: ringSize,
          height: ringSize,
          ['--pr-color']: `color-mix(in srgb, ${color} 90%, transparent)`,
        }}
      />
      {particles.map((p) => (
        <span
          key={p.id}
          className="particle-dot"
          style={{
            left: p.x,
            top: p.y,
            width: p.size,
            height: p.size,
            background: color,
            boxShadow: p.glow ? `0 0 8px ${color}, 0 0 20px color-mix(in srgb, ${color} 70%, transparent)` : `0 0 6px ${color}`,
            opacity: p.opacity,
            animationDuration: `${p.dur}ms`,
            ['--dx']: `${p.dx}px`,
            ['--dy']: `${p.dy}px`,
            ['--rot']: `${p.rot}deg`,
            ['--ds']: `${p.ds}`,
          }}
        />
      ))}
    </div>
  );
}