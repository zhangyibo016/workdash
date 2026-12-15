'use client';

import { useEffect, useState } from 'react';

const pad = (n) => String(n).padStart(2, '0');

// 月份缩写写成固定数组而不是 toLocaleDateString：等宽排版要求每个字位
// 宽度一致，交给 locale 会随系统语言变成「9月」「sept.」「SEP.」，
// 在 JetBrains Mono 里就会错位。固定表保证任何机器上都对齐。
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/**
 * 顶栏右侧的时钟，精确到秒。
 *
 * 极客感来自两处，都很克制：
 *   1. JetBrains Mono 等宽 + tabular-nums —— 数字跳动时宽度不抖，不会推挤布局
 *   2. SEP 27 15:04:09 的读数格式 —— 像一行系统读数，不像手表
 *
 * 秒位压暗一档，冒号也压暗一档，但都不做动画：这里只要「在跳」的实感，
 * 闪烁反而会在常驻顶栏上变成干扰源。
 *
 * 日期刻意不显示年份：顶栏常驻、每天都要看，年份是冗余信息，而月份从
 * 数字看不出是几月 —— 换成缩写正好把这个信息补回来，还省了 5 个字符。
 *
 * 刻意不做的事：不做七段数码管。数码管是「复古显示器」的符号语言，
 * 和 WorkDash 的银白单色现代感是两套语言，凑在一起会打架。银白等宽更合适。
 *
 * 时间对齐到整秒边界再跳。那个 +30ms 余量必须有：定时器只要比系统时钟
 * 快那么一点点，不留余量就会永远等不到下一个边界，卡在某一秒。
 */
export default function HeaderClock() {
  // 留 null 避开 hydration：服务端不知道此刻几点，首帧先留等宽占位，
  // 挂载后再上真值，否则 SSR 的 markup 和客户端对不上。
  const [now, setNow] = useState(null);

  useEffect(() => {
    let timer;
    const tick = () => {
      const d = new Date();
      setNow(d);
      timer = setTimeout(tick, 1000 - (d.getTime() % 1000) + 30);
    };
    tick();
    return () => clearTimeout(timer);
  }, []);

  const mon = now ? MONTHS[now.getMonth()] : '---';
  const dd = now ? pad(now.getDate()) : '--';
  const hh = now ? pad(now.getHours()) : '00';
  const mi = now ? pad(now.getMinutes()) : '00';
  const ss = now ? pad(now.getSeconds()) : '00';

  return (
    <time
      className="hclock"
      dateTime={now ? now.toISOString() : undefined}
      aria-label={now ? now.toLocaleString('zh-CN') : '加载中'}
    >
      <span className="hclock__date" aria-hidden="true">
        {mon} {dd}
      </span>
      <span className="hclock__time" aria-hidden="true">
        {hh}
        <span className="hclock__colon">:</span>
        {mi}
        <span className="hclock__colon">:</span>
        <span className="hclock__ss">{ss}</span>
      </span>
    </time>
  );
}
