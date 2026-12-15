/**
 * lib/dashboard/time.js — 工作台建议的时区时间工具（纯函数）。
 *
 * 只做一件事：把一个 Date 解释成「用户所在时区的墙上时间」。
 * 服务器容器跑 UTC 或别的时区都无所谓，日/时/分一律按 APP_TIMEZONE
 * （settings 里的 app.timezone，默认 Asia/Shanghai）来算。
 */

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/**
 * @param {Date} [now]
 * @param {string} [timeZone]
 * @returns {{dateStr:string, hm:string, hour:number, minute:number, minutes:number, weekday:number, weekdayZh:string, timeZone:string}}
 */
export function zonedParts(now = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const tz = String(timeZone || DEFAULT_TIME_ZONE);
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    }).formatToParts(now);
  } catch {
    // 非法时区不应当让整块建议挂掉：退回进程本地时间。
    return localParts(now);
  }
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  // 某些 ICU 实现在 24 小时制下把午夜给成 24。
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const weekdayName = get('weekday');
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
    weekdayName.slice(0, 3),
  );

  return {
    dateStr: `${year}-${pad(month)}-${pad(day)}`,
    hm: `${pad(hour)}:${pad(minute)}`,
    hour,
    minute,
    minutes: hour * 60 + minute,
    weekday: weekday >= 0 ? weekday : now.getDay(),
    weekdayZh: WEEKDAY_ZH[weekday >= 0 ? weekday : now.getDay()],
    timeZone: tz,
  };
}

function localParts(now) {
  const hour = now.getHours();
  const minute = now.getMinutes();
  return {
    dateStr: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    hm: `${pad(hour)}:${pad(minute)}`,
    hour,
    minute,
    minutes: hour * 60 + minute,
    weekday: now.getDay(),
    weekdayZh: WEEKDAY_ZH[now.getDay()],
    timeZone: 'local',
  };
}

/**
 * 把「某天的某分钟」换算成绝对时刻（ISO），供前端做实时倒计时。
 * 时区偏移用 Intl 反推，兼容无夏令时的中国时区与有夏令时的时区。
 */
export function isoFromZoned(dateStr, minutes, timeZone = DEFAULT_TIME_ZONE) {
  const dateParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  const total = Math.round(Number(minutes));
  if (!dateParts || !Number.isFinite(total)) return null;
  const [, y, m, d] = dateParts.map(Number);
  const hh = Math.floor(((total % 1440) + 1440) % 1440 / 60);
  const mm = total % 60;
  const asUtc = Date.UTC(y, m - 1, d, hh, mm);
  const offsetMs = zonedOffsetMs(new Date(asUtc), timeZone);
  return new Date(asUtc - offsetMs).toISOString();
}

function zonedOffsetMs(date, timeZone) {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = Object.fromEntries(
      dtf.formatToParts(date).map((part) => [part.type, part.value]),
    );
    const asTz = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second),
    );
    return asTz - date.getTime();
  } catch {
    return 0;
  }
}

export function pad(value) {
  return String(value).padStart(2, '0');
}

/** "07:30" → 450；非法值返回 null。 */
export function hmToMinutes(hm) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '').trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

/** 450 → "07:30" */
export function minutesToHm(minutes) {
  const m = ((Number(minutes) % (24 * 60)) + 24 * 60) % (24 * 60);
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/**
 * 钉钉/数据库里的 naive timestamp 按「上海墙钟」存，没有时区；
 * 这里统一按 +08:00 解释成毫秒，避免容器时区不同导致时间漂移。
 */
export function naiveToMs(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  const text = String(value).trim();
  if (!text) return null;
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text)
    ? text
    : `${text.replace(' ', 'T')}+08:00`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}
