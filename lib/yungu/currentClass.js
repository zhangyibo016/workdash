/**
 * 「现在是什么课」的状态机。
 *
 * 单独抽出来是为了能穷举测试 —— 这个逻辑错一次用户就会漏掉上课或者白跑一趟，
 * 靠肉眼看页面是验不出来的。
 *
 * 比较一律用「当天第几分钟」，不用 epoch：start/end 的 "HH:MM" 是平台直接给的
 * 展示值，按分钟比和页面上显示的时间永远一致，也不掺定时区/夏令时的换算。
 */

const HM = /^(\d{1,2}):(\d{2})$/;

export function parseHM(value) {
  const m = HM.exec(String(value ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function formatHM(minutes) {
  if (minutes == null) return '';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function localDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 只认真课程：起床/出寝/放学/熄灯就寝是零时长的作息条目，不该算「课」。 */
function coursesOf(day) {
  if (!day || !Array.isArray(day.entries)) return [];
  return day.entries
    .filter((e) => e && e.isCourse)
    .map((e) => {
      const start = parseHM(e.start);
      const end = parseHM(e.end);
      return { ...e, startMin: start, endMin: end == null ? start : end };
    })
    .filter((e) => e.startMin != null)
    .sort((a, b) => a.startMin - b.startMin);
}

/**
 * @param {object} schedule /api/yungu/schedule 的返回
 * @param {Date} now
 * @returns {{
 *   state: 'no-data'|'no-class'|'in-class'|'upcoming'|'done',
 *   today: string, dayName?: string,
 *   current?: object, next?: object,
 *   endsInMin?: number, startsInMin?: number,
 *   tomorrow?: object, covered?: {weekStart:string, weekEnd:string}
 * }}
 */
export function computeNowClass(schedule, now = new Date()) {
  const today = localDateKey(now);
  const covered = { weekStart: schedule?.weekStart, weekEnd: schedule?.weekEnd };
  const days = Array.isArray(schedule?.days) ? schedule.days : [];
  const day = days.find((d) => d?.date === today);

  // 快照是滚动一周，跨天后会暂时没有「今天」这一行。这时候必须说「数据没覆盖」
  // 而不是「今天没课」—— 后者会让以为有课的人白跑一趟。
  if (!day) return { state: 'no-data', today, covered };

  const courses = coursesOf(day);
  if (courses.length === 0) return { state: 'no-class', today, dayName: day.dayName, covered };

  const nowMin = now.getHours() * 60 + now.getMinutes();

  // 上课中：占 [start, end)。所以 now 正好等于 end 时不算在上课，会掉进
  // 下面的 upcoming，正好给出用户要的「刚下课 → 显示下一节」。
  const current = courses.find((c) => c.startMin <= nowMin && nowMin < c.endMin) || null;
  const next = courses.find((c) => c.startMin > nowMin) || null;

  // 明天第一节（快照里存在明天才给）
  const tomorrowDay = days
    .filter((d) => typeof d?.date === 'string' && d.date > today)
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  const tomorrowFirst = coursesOf(tomorrowDay)[0] || null;

  if (current) {
    return {
      state: 'in-class',
      today,
      dayName: day.dayName,
      current,
      next,
      endsInMin: current.endMin - nowMin,
      tomorrow: tomorrowFirst,
      covered,
    };
  }
  if (next) {
    return {
      state: 'upcoming',
      today,
      dayName: day.dayName,
      next,
      startsInMin: next.startMin - nowMin,
      tomorrow: tomorrowFirst,
      covered,
    };
  }
  return {
    state: 'done',
    today,
    dayName: day.dayName,
    tomorrow: tomorrowFirst,
    covered,
  };
}

/** 「还有 2 小时 15 分」这种，够短就直接说分钟。 */
export function humanizeGap(minutes) {
  if (minutes == null || !Number.isFinite(minutes)) return '';
  if (minutes <= 0) return '即将开始';
  if (minutes < 60) return `${minutes} 分钟`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}
