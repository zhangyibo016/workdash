'use client';

import { useEffect, useRef } from 'react';
import { useV3Theme } from '@/lib/v3Theme';

/** 统一星云色板：冷白 / 灰钢蓝 / 淡紫 / 暖橙 */
const PALETTE = [
  '226,236,255',
  '128,142,172',
  '100,134,255',
  '255,166,108',
];

function pickColor() {
  const roll = Math.random();
  if (roll < 0.7) return PALETTE[0];
  if (roll < 0.86) return PALETTE[1];
  if (roll < 0.96) return PALETTE[2];
  return PALETTE[3];
}

/**
 * 整页固定星场（深空配色专属）。
 * - 静止时慢速随机漂移；滚动时以「滚动能量」让粒子本体加速，不画尾迹。
 * - 滚动停止后约 0.4–0.8s 平滑回落。
 * - prefers-reduced-motion：只画一次静态帧，不漂移、不响应滚动。
 * - 页面不可见时暂停绘制。
 *
 * 性能约束（这是全站常驻的逐帧绘制，必须克制）：
 * - DPR 封顶 1：星尘是 0.5–2px 的点，Retina 采样没有视觉收益，
 *   却会让每帧 clearRect 的像素量 ×4（GPU 常驻开销的主要来源）；
 * - 只用 fillRect + 预计算 rgba 字符串，避免每颗星 beginPath/arc/fill
 *   和临时字符串分配。
 */

export default function StarField() {
  const theme = useV3Theme();
  const canvasRef = useRef(null);

  useEffect(() => {
    if (theme === 'light') return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let width = 0;
    let height = 0;
    let stars = [];
    let raf = 0;
    let last = 0;
    let energy = 0;
    let lastScroll = 0;

    const seed = () => {
      const count = width < 768 ? 260 : 600;
      stars = Array.from({ length: count }, () => {
        const big = Math.random() > 0.86;
        const rgb = pickColor();
        const alpha = 0.14 + Math.random() * 0.34;
        return {
          x: Math.random() * width,
          y: Math.random() * height,
          depth: Math.random(),
          angle: Math.random() * Math.PI * 2,
          size: big ? 1.3 + Math.random() * 1.3 : 0.5 + Math.random() * 0.8,
          // 颜色 + 透明度预先拼好，逐帧不再构造字符串。
          fill: `rgba(${rgb},${alpha.toFixed(3)})`,
        };
      });
    };

    const paint = () => {
      ctx.clearRect(0, 0, width, height);
      for (const star of stars) {
        ctx.fillStyle = star.fill;
        ctx.fillRect(star.x, star.y, star.size, star.size);
      }
    };

    const frame = (time) => {
      raf = window.requestAnimationFrame(frame);

      const dt = Math.min(0.05, (time - last) / 1000 || 0.016);
      last = time;

      ctx.clearRect(0, 0, width, height);
      for (const star of stars) {
        const speed = dt * (4 + energy * 150) * (0.3 + star.depth);
        star.x += Math.cos(star.angle + star.depth * 2) * speed;
        star.y += Math.sin(star.angle * 1.3 + star.depth) * speed;

        if (star.x < -4) star.x = width + 4;
        else if (star.x > width + 4) star.x = -4;
        if (star.y < -4) star.y = height + 4;
        else if (star.y > height + 4) star.y = -4;

        ctx.fillStyle = star.fill;
        ctx.fillRect(star.x, star.y, star.size, star.size);
      }

      energy *= Math.pow(0.93, dt * 60);
    };

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      // DPR 固定 1：见文件头的性能约束。
      canvas.width = width;
      canvas.height = height;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      seed();
      if (reduced) paint();
    };

    const onScroll = () => {
      const delta = Math.abs(window.scrollY - lastScroll);
      lastScroll = window.scrollY;
      energy = Math.min(1, energy + delta / 150);
    };

    const start = () => {
      if (reduced || raf) return;
      last = performance.now();
      raf = window.requestAnimationFrame(frame);
    };

    const stop = () => {
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
    };

    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };

    resize();
    lastScroll = window.scrollY;

    if (!reduced) {
      start();
      window.addEventListener('scroll', onScroll, { passive: true });
      document.addEventListener('visibilitychange', onVisibility);
    }
    window.addEventListener('resize', resize);

    return () => {
      stop();
      window.removeEventListener('resize', resize);
      window.removeEventListener('scroll', onScroll);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [theme]);

  if (theme === 'light') return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: -1,
        pointerEvents: 'none',
      }}
    />
  );
}