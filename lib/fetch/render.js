/**
 * lib/fetch/render.js — shared formatting for captured notes.
 *
 * Every dws source reports times either as an epoch-millisecond number or as an
 * Asia/Shanghai wall-clock string, and the container runs UTC. Rendering goes
 * through one helper so a note never mixes a +8h-skewed timestamp with a correct
 * one (the bug services/dingtalk-bridge/dwsTime.js was written for).
 */

import { parseDwsTime } from '@/services/dingtalk-bridge/dwsTime.js';

const SHANGHAI = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/**
 * Format any dws-ish timestamp as `YYYY-MM-DD HH:mm` in Asia/Shanghai.
 * @param {Date | number | string} value
 * @returns {string}
 */
export function shanghaiLabel(value) {
  if (value === null || value === undefined || value === '') return '';
  const date = value instanceof Date ? value : parseDwsTime(value);
  if (Number.isNaN(date.getTime())) return '';
  const parts = Object.fromEntries(
    SHANGHAI.formatToParts(date).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** Format a millisecond duration as `H 小时 M 分` (or minutes/seconds when short). */
export function durationLabel(ms) {
  const total = Math.max(0, Math.round(Number(ms || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours} 小时 ${minutes} 分`;
  if (minutes) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}

/**
 * Shorten long bodies so one capture cannot dwarf the vault.
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function clip(text, max) {
  const value = String(text ?? '').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, max)}…（已截断，共 ${value.length} 字）`;
}

/** Join non-empty parts with a separator, ignoring nullish/blank entries. */
export function joinParts(parts, separator = ' · ') {
  return parts
    .map((part) =>
      part === null || part === undefined ? '' : String(part).trim(),
    )
    .filter(Boolean)
    .join(separator);
}
