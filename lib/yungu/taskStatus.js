// 作业卡片的四分类状态。云谷的 doTaskStatus 是平台原始文案（未交/待修改/已交/
// 已确认），直接透传看不清真正的紧迫度：未交里混着今天要交的和下周才交的。
// 而平台的 ifTimeout 在这份数据里表达的是「交晚了」（已交/已确认的作业也会挂
// true），拿它给未交作业标逾期会全军覆没、还会在已交的卡上挂个吓人的红标。
//
// 这里统一用真实数据往四个状态归：
//   - 待交作业  未交，且距截止还有 24 小时以上
//   - 即将截止  未交，24 小时内到期
//   - 待修改    平台明确标注要求返工
//   - 已逾期    未交，且已过截止
// 已交 / 已确认不参与四分类，保留平台文案（完成状态没法用这四个词描述）。
// 判定走 deadlineTimeMillis 而不是 deadline 的 MM-DD HH:mm 短格式：短格式
// 无年份、跨年会有歧义，millis 是 epoch，可以直接和 Date.now() 比。
//
// nowMs 为 null（SSR 首帧拿不到此刻）时退化成 ifTimeout 粗判，和列表分组的
// bucketOf 保持一致，保证徽章落点和分组标题首帧不打架；真正的时间差由挂载后
// 的 now 补上。

const STATUS_STYLES = {
  待交作业: {
    box: 'color-mix(in srgb, var(--accent) 12%, transparent)',
    text: 'var(--accent)',
  },
  即将截止: {
    box: 'color-mix(in srgb, var(--warning) 12%, transparent)',
    text: 'var(--warning)',
  },
  // 待修改取「琥珀偏红」的橙：和即将截止的琥珀、已逾期的红都拉开，一眼能分开
  待修改: {
    box: 'color-mix(in srgb, var(--warning) 18%, transparent)',
    text: 'color-mix(in srgb, var(--warning) 55%, var(--error))',
  },
  已逾期: {
    box: 'color-mix(in srgb, var(--error-strong) 12%, transparent)',
    text: 'var(--error-strong)',
  },
  已交: {
    box: 'color-mix(in srgb, var(--success) 12%, transparent)',
    text: 'var(--success)',
  },
  已确认: {
    box: 'color-mix(in srgb, var(--text-secondary) 12%, transparent)',
    text: 'var(--text-secondary)',
  },
  未知: {
    box: 'color-mix(in srgb, var(--text-secondary) 12%, transparent)',
    text: 'var(--text-secondary)',
  },
};

const LAST_24H = 86400000;

// How soon a settled assignment starts showing its own countdown, in days.
// Earlier than this the notice is just noise on every completed row; the goal is
// to warn before the record disappears, not to decorate it permanently.
export const EXPIRY_WARNING_DAYS = 10;

// Must mirror toEpochMs() in services/yungu-bridge/collector.mjs — same value,
// same fallback order. If these two drift, the UI would count down to a different
// moment than the collector actually deletes on.
function toEpochMs(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  // 'YYYY-MM-DD HH:mm:ss' -> explicit T form so Safari parses it too. No Z: the
  // value is already local time, and appending Z would shift it by the offset.
  const parsed = Date.parse(text.replace(' ', 'T'));
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * 距离这条已交作业被本地保留策略彻底删除还有多久。
 *
 * Mirrors pruneSettledTasks() in the collector: the clock starts at the last
 * submission (modifiedTime), not at the deadline. Unsettled work never expires,
 * so it returns null for 未交 / 待修改.
 *
 * @returns {{daysLeft: number, label: string}|null}
 */
export function taskExpiry(task, retentionDays, nowMs) {
  if (!task || !retentionDays) return null;
  // Accept a Date as well as epoch ms: callers keep the clock as a Date for the
  // hydration-safe `now` state, and silently getting NaN out of the arithmetic
  // below would hide the countdown rather than break loudly.
  const now = nowMs == null ? NaN : Number(nowMs);
  if (!Number.isFinite(now)) return null;
  const status = task.doTaskStatus;
  if (status !== '已交' && status !== '已确认') return null;

  const stamp =
    toEpochMs(task.modifiedTime) ||
    toEpochMs(task.publishTimeMillis) ||
    toEpochMs(task.deadlineTimeMillis);
  // No usable timestamp: the collector keeps such records forever (`stamp > 0` is
  // required to prune), so there is nothing to count down to.
  if (!(stamp > 0)) return null;

  const expiresAt = stamp + retentionDays * LAST_24H;
  const daysLeft = Math.floor((expiresAt - now) / LAST_24H);
  if (daysLeft > EXPIRY_WARNING_DAYS) return null;

  const label =
    daysLeft < 0
      ? '已过保留期'
      : daysLeft === 0
        ? '今天清除'
        : daysLeft === 1
          ? '明天清除'
          : `${daysLeft} 天后清除`;
  return { daysLeft, label };
}

/**
 * 计算一条作业卡片该显示的状态徽章。
 * @param {object|null} task 云谷任务对象
 * @param {number|null} nowMs 当前时刻（epoch 毫秒）；null 表示 SSR 首帧
 * @returns {{label: string, box: string, text: string}}
 */
export default function taskStatus(task, nowMs) {
  const status = task?.doTaskStatus;
  if (status === '已交' || status === '已确认' || status === '待修改') {
    return { label: status, ...STATUS_STYLES[status] };
  }
  if (status !== '未交') {
    return { label: status || '未知', ...STATUS_STYLES['未知'] };
  }

  const ms = task.deadlineTimeMillis;
  if (nowMs == null) {
    return task.ifTimeout
      ? { label: '已逾期', ...STATUS_STYLES['已逾期'] }
      : { label: '待交作业', ...STATUS_STYLES['待交作业'] };
  }
  if (ms && ms <= nowMs) return { label: '已逾期', ...STATUS_STYLES['已逾期'] };
  if (ms && ms - nowMs <= LAST_24H)
    return { label: '即将截止', ...STATUS_STYLES['即将截止'] };
  return { label: '待交作业', ...STATUS_STYLES['待交作业'] };
}
