/**
 * lib/dingtalk/calendarRules.js — pure validation helpers for the DingTalk
 * calendar write actions.
 *
 * Kept free of imports so `lib/mcp/actions.js` (the lightweight gate whitelist)
 * can validate arguments at prepare time without pulling in the CLI runner.
 *
 * Semantics verified against the live `dws calendar` CLI:
 *   - update 改时间必须 start+end 一起给，只给一个会拿新时间覆盖另一边。
 *   - 循环规则没有 thisEventOnly / thisAndFollowing；改循环必须 pattern+range
 *     全量重传，只传一部分会被服务端覆盖成残缺规则。
 *   - 循环规则里 noEnd 的系列等同无限，不能靠列实例做批量操作。
 */

export const RECURRENCE_TYPES = [
  'daily',
  'weekly',
  'absoluteMonthly',
  'relativeMonthly',
  'absoluteYearly',
];

export const RECURRENCE_RANGE_TYPES = ['noEnd', 'endDate', 'numbered'];

export const RECURRENCE_MONTH_INDEXES = [
  'first',
  'second',
  'third',
  'fourth',
  'last',
];

export const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

/** ISO-8601 instant with an explicit offset (or Z). Date-only is rejected. */
const ISO_INSTANT_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * @param {string} value
 * @param {string} label
 * @returns {string|null} error message, or null when valid
 */
export function validateIsoInstant(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    return `${label} 必须是带时区偏移的 ISO-8601 时间，如 2026-09-30T14:00:00+08:00`;
  }
  const text = value.trim();
  if (!ISO_INSTANT_RE.test(text)) {
    return `${label} 必须带显式时区偏移（Z 或 +08:00），且精确到时刻；收到 ${text}`;
  }
  if (Number.isNaN(Date.parse(text))) {
    return `${label} 不是有效时间：${text}`;
  }
  return null;
}

/**
 * Validate a complete recurrence rule. Any recurrence field means the whole
 * pattern+range must be present — mirroring what the CLI does server-side.
 * @param {unknown} recurrence
 * @returns {string[]} human-readable errors (empty = valid)
 */
export function validateRecurrence(recurrence) {
  if (recurrence == null) return [];
  if (typeof recurrence !== 'object' || Array.isArray(recurrence)) {
    return ['recurrence 必须是对象（pattern+range 全量字段）'];
  }

  const errors = [];
  const rec = /** @type {Record<string, unknown>} */ (recurrence);

  if (!RECURRENCE_TYPES.includes(rec.type)) {
    errors.push(`recurrence.type 只能是 ${RECURRENCE_TYPES.join(' / ')}`);
  }
  const interval = Number(rec.interval);
  if (!Number.isInteger(interval) || interval <= 0) {
    errors.push('recurrence.interval 必须是大于 0 的整数');
  }

  if (rec.type === 'weekly' || rec.type === 'relativeMonthly') {
    const days = Array.isArray(rec.daysOfWeek)
      ? rec.daysOfWeek
      : typeof rec.daysOfWeek === 'string'
        ? rec.daysOfWeek.split(',').map((d) => d.trim()).filter(Boolean)
        : [];
    if (days.length === 0) {
      errors.push('weekly / relativeMonthly 必须提供 recurrence.daysOfWeek');
    } else {
      const invalid = days.filter((day) => !WEEKDAYS.includes(day));
      if (invalid.length) {
        errors.push(
          `recurrence.daysOfWeek 只能是 ${WEEKDAYS.join(' / ')}；非法值：${invalid.join(', ')}`,
        );
      }
    }
  }

  if (rec.type === 'absoluteMonthly' || rec.type === 'absoluteYearly') {
    const day = Number(rec.dayOfMonth);
    if (!Number.isInteger(day) || day < 1 || day > 31) {
      errors.push('absoluteMonthly / absoluteYearly 必须提供 1-31 的 recurrence.dayOfMonth');
    }
  }

  if (rec.type === 'relativeMonthly') {
    if (!RECURRENCE_MONTH_INDEXES.includes(rec.index)) {
      errors.push(
        `relativeMonthly 必须提供 recurrence.index（${RECURRENCE_MONTH_INDEXES.join(' / ')}）`,
      );
    }
  }

  if (rec.firstDayOfWeek !== undefined) {
    if (!WEEKDAYS.includes(rec.firstDayOfWeek)) {
      errors.push(
        `recurrence.firstDayOfWeek 只能是 ${WEEKDAYS.join(' / ')}`,
      );
    }
  }

  if (!RECURRENCE_RANGE_TYPES.includes(rec.rangeType)) {
    errors.push(`recurrence.rangeType 只能是 ${RECURRENCE_RANGE_TYPES.join(' / ')}`);
  } else if (rec.rangeType === 'endDate') {
    const err = validateIsoInstant(rec.endDate, 'recurrence.endDate');
    if (err) errors.push(err);
  } else if (rec.rangeType === 'numbered') {
    const count = Number(rec.count);
    if (!Number.isInteger(count) || count <= 0) {
      errors.push('rangeType=numbered 时必须提供大于 0 的 recurrence.count');
    }
  }

  return errors;
}

/**
 * True when the caller supplied a recurrence rule (even a partial one).
 * Used by update to tell "clear/leave alone" apart from "replace".
 * @param {unknown} recurrence
 */
export function hasRecurrence(recurrence) {
  return recurrence !== undefined && recurrence !== null;
}
