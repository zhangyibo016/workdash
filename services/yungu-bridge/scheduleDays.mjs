/**
 * 课表「哪一天」的推导与裁剪。
 *
 * 单独抽出来是为了能穷举测试 —— 这里错一次的后果很直接：
 *  - 哪天排在前面是用户每天第一眼看到的东西，错了整个课表就没法用；
 *  - 某天 `date` 算错，首页「现在是什么课」会误报「数据没覆盖今天」，
 *    而那句话会让人以为今天有课，白跑一趟。
 *
 * 平台只给 7 个「天」桶，日期得自己推。空日没有 startTime 可用，所以
 * 一律以周一零点为基准按序推，而不是靠首条 entry 反推 —— 后者一遇到
 * 空日就退化成 null。
 */

/** 本地时区的 YYYY-MM-DD。不能碰 toISOString，那是 UTC，会整体差一天。 */
export function localDateKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 按「日历日」加天数，而不是加 86400000 毫秒。
 * 夏令时切换那天加一毫秒算出的本地日期会跳到 23:00 或 01:00，
 * 跨时区/换季时把课表归到错误的某天，setDate 则始终走日历语义。
 */
export function addDaysKey(base, days) {
  const d = base instanceof Date ? new Date(base.getTime()) : new Date(base);
  d.setDate(d.getDate() + days);
  return localDateKey(d);
}

export const DAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/**
 * 把平台返回的 7 个天桶整理成「今天起、按日期升序」的列表。
 *
 * - 每个天都补上真实日期（空日的 date 不再是 null）
 * - 已经过完的天直接丢掉：它们在页面上只会挤在今天前面，且每天都没意义
 * - 保留顺序即日期升序，所以「今天」自然落在第一位（周一时不丢任何天）
 *
 * @param {Array<Array<object>>} raw 平台按周一~周日排列的原始天桶
 * @param {{weekStart: number, today?: string, keepPast?: boolean}} opts
 * @returns {{days: object[], dropped: number}}
 */
export function normaliseScheduleDays(raw, { weekStart, today, keepPast = false } = {}) {
  const buckets = Array.isArray(raw) ? raw : [];
  const base = new Date(weekStart);
  const todayKey = today || localDateKey(new Date());

  const all = buckets.map((entries, index) => {
    const list = Array.isArray(entries) ? entries : [];
    return {
      index,
      dayName: DAY_NAMES[index] ?? `第${index + 1}天`,
      // 空日也要有日期：它是「今天没课」和「今天没采到」的唯一区别
      date: addDaysKey(base, index),
      entries: list,
    };
  });

  if (keepPast) return { days: all, dropped: 0 };

  // buckets 已按日期升序，过滤后仍然升序 —— 不用再 sort。
  const kept = all.filter((day) => day.date >= todayKey);
  return { days: kept, dropped: all.length - kept.length };
}

/**
 * 快照是否覆盖某一天。
 *
 * 采集器用它判断「这一轮到底有没有刷到今天的课表」：空返回被护栏拦下时，
 * 磁盘上留着的还是上一份，日期对不上就说明今天这份还没到，需要重试。
 * 只比对日期桶（空日也有日期桶），不看当天有没有课 —— 没课和没采到
 * 在快照里本来就靠这个区分。
 */
export function snapshotCoversDay(snapshot, dayKey) {
  if (!dayKey) return false;
  const days = Array.isArray(snapshot?.days) ? snapshot.days : [];
  return days.some((day) => day?.date === dayKey);
}

/**
 * 把原始 entry 转成前端要的形状。
 * 顺手丢掉 null / 非对象项：这里崩一次不是少一条课，而是整个采集进程挂掉、
 * 课表停在昨天。宁可少一条，也不能让整页数据停更。
 */

// 活动（社团 / Win time 这类）平台不给 courseColor，采集时兜一个固定色。
// 橙色与现有科目色（蓝/棕/绿/紫/青/粉/土黄）都拉得开，一眼能认出是活动。
const ACTIVITY_COLOR = '#E8833A';

export function toScheduleEntries(entries) {
  const list = (Array.isArray(entries) ? entries : []).filter(
    (item) => item && typeof item === 'object' && Number.isFinite(item.startTime),
  );
  return list.map((item) => ({
    name: item.name,
    startTime: item.startTime,
    endTime: item.endTime,
    start: clock(item.startTime),
    end: item.endTime === item.startTime ? null : clock(item.endTime),
    period: item.courseSort ?? null,
    color: item.courseColor ?? (item.scheduleType === 3 ? ACTIVITY_COLOR : null),
    scheduleType: item.scheduleType ?? null,
    // 活动（scheduleType 3）按需求也算作课程：计入课时统计、参与「只看课程」
    // 过滤、上彩色格子、进「正在上课」横幅。作息项（scheduleType null）不算。
    isCourse: item.scheduleType === 2 || item.scheduleType === 3,
    // 教室：平台字段叫 playground（如 "D413"）；外部场地走 outsidePlaygroundName
    location: item.playground ?? item.outsidePlaygroundName ?? null,
  }));
}

function clock(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
