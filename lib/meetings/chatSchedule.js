/**
 * lib/meetings/chatSchedule.js — recover a meeting's schedule from DingTalk
 * chat announcements when there is no calendar event.
 *
 * Many school events (guest lectures, briefings) are announced in a group or
 * 1:1 chat instead of being booked as a calendar event. `dws aisearch behavior`
 * can search the day's IM history by keyword; this module turns the returned
 * snippets into the same candidate shape the calendar card already consumes.
 *
 * Design boundary:
 *   - The parser only accepts a snippet when it contains an explicit date and
 *     an explicit time range on the recording's Shanghai day. Everything else
 *     is dropped: a false "match" is worse than no candidate.
 *   - Chat candidates never carry attendees. The announcement's sender is an
 *     organizer hint, not proof of attendance; people still come from the
 *     calendar or the user's confirmation.
 */

import { execFile } from 'node:child_process';

import { firstJsonDocument } from '@/lib/dingtalk/calendarCli';
import { shanghaiDayKey } from './calendarContext';

const DWS_PATH = process.env.DWS_PATH || 'dws';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_QUERIES = '讲座,分享,会议,沙龙,工作坊,时间,地点';

function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * Build an Asia/Shanghai instant from wall-clock parts.
 * @returns {Date|null}
 */
function shanghaiDate(year, month, day, hour, minute) {
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day) ||
    !Number.isFinite(hour) ||
    !Number.isFinite(minute)
  ) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const date = new Date(
    `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:00+08:00`,
  );
  return Number.isNaN(date.getTime()) ? null : date;
}

function datePartsFromMessage(messageDate) {
  const dayKey = shanghaiDayKey(messageDate);
  const [year, month, day] = dayKey.split('-').map(Number);
  return { year, month, day };
}

/**
 * How many days from the message date a relative word points at.
 * @returns {number|null}
 */
function relativeDayOffset(text) {
  if (text.includes('今天') || text.includes('今日')) return 0;
  if (text.includes('明天') || text.includes('明日')) return 1;
  if (text.includes('后天')) return 2;
  if (text.includes('昨天') || text.includes('昨日')) return -1;
  return null;
}

/**
 * Apply 上午/下午/中午/晚上 to an hour when the announcement omits 24h form.
 */
function applyPeriod(hour, period) {
  const p = String(period || '');
  if (!p) return hour;
  if (p.includes('下午') || p.includes('晚上')) {
    return hour < 12 ? hour + 12 : hour;
  }
  if (p.includes('中午')) {
    return hour < 12 ? hour + 12 : hour;
  }
  return hour;
}

function extractTitle(text) {
  const quoted = text.match(/《([^》]{2,60})》/);
  if (quoted) return quoted[1].trim();
  const line = text
    .split(/\n+/)
    .map((part) => part.trim())
    .find((part) => /讲座|分享|沙龙|工作坊|宣讲|会议/.test(part));
  if (!line) return '';
  return line
    .replace(/^[^\n:：]{1,20}[:：]\s*/, '')
    .replace(/\d{1,2}月\d{1,2}日.*$/, '')
    .slice(0, 80)
    .trim();
}

function extractLocation(text) {
  const explicit = text.match(/(?:地点|地址|教室|会场)[:：]\s*([^\n，,；;。]+)/);
  if (explicit) return explicit[1].trim();
  const room = text.match(/\b([A-D]\d{2,4})\s*(?:教室|室)?/);
  return room ? room[1].trim() : null;
}

function extractTimeRange(text) {
  // "12:00-12:50", "12：00–12：50", "下午2:00~3:30"
  const range = text.match(
    /(上午|下午|中午|晚上|早上)?\s*(\d{1,2})[:：](\d{2})\s*(?:-|–|—|~|～|至|到)\s*(上午|下午|中午|晚上|早上)?\s*(\d{1,2})[:：](\d{2})/,
  );
  if (!range) return null;
  const startHour = applyPeriod(Number(range[2]), range[1]);
  const endHour = applyPeriod(Number(range[5]), range[4] || range[1]);
  return {
    startHour,
    startMinute: Number(range[3]),
    endHour,
    endMinute: Number(range[6]),
  };
}

/**
 * Parse one chat snippet into zero or more scheduled events.
 *
 * @param {string} text - message text (may contain several lines/messages)
 * @param {object} options
 * @param {Date|string} options.messageDate - when the message was sent
 * @returns {{title:string,start:Date,end:Date,location:string|null}[]}
 */
export function parseAnnouncementText(text, { messageDate } = {}) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const message = new Date(messageDate);
  if (Number.isNaN(message.getTime())) return [];

  const timeRange = extractTimeRange(raw);
  if (!timeRange) return [];

  const { year, month, day } = datePartsFromMessage(message);
  let eventDate = null;

  const absolute = raw.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/);
  const monthDay = raw.match(/(\d{1,2})月(\d{1,2})日/);
  const slashDay = raw.match(/(\d{1,2})\/(\d{1,2})(?!\d)/);
  const offset = relativeDayOffset(raw);

  if (absolute) {
    eventDate = shanghaiDate(
      Number(absolute[1]),
      Number(absolute[2]),
      Number(absolute[3]),
      timeRange.startHour,
      timeRange.startMinute,
    );
  } else if (monthDay) {
    eventDate = shanghaiDate(
      year,
      Number(monthDay[1]),
      Number(monthDay[2]),
      timeRange.startHour,
      timeRange.startMinute,
    );
  } else if (slashDay) {
    eventDate = shanghaiDate(
      year,
      Number(slashDay[1]),
      Number(slashDay[2]),
      timeRange.startHour,
      timeRange.startMinute,
    );
  } else if (offset != null) {
    const shifted = new Date(
      `${year}-${pad2(month)}-${pad2(day)}T00:00:00+08:00`,
    );
    shifted.setDate(shifted.getDate() + offset);
    const parts = datePartsFromMessage(shifted);
    eventDate = shanghaiDate(
      parts.year,
      parts.month,
      parts.day,
      timeRange.startHour,
      timeRange.startMinute,
    );
  }

  if (!eventDate) return [];

  const endDate = shanghaiDate(
    eventDate.getFullYear(),
    eventDate.getMonth() + 1,
    eventDate.getDate(),
    timeRange.endHour,
    timeRange.endMinute,
  );
  if (!endDate || endDate.getTime() <= eventDate.getTime()) return [];

  const title = extractTitle(raw);
  return [
    {
      title,
      start: eventDate,
      end: endDate,
      location: extractLocation(raw),
    },
  ];
}

function dayKeyOfShanghai(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Turn `dws aisearch behavior` hits into prefill candidates.
 *
 * @param {object[]} results - aisearch result rows ({date, snippet, meta})
 * @param {object} options
 * @param {string|Date} options.at - recording start
 * @param {number} [options.durationMs]
 * @param {number} [options.windowMinutes] - same "nearby" window as calendar
 * @returns {object[]} candidates, best first
 */
export function chatCandidatesFromResults(
  results,
  { at, durationMs = 60 * 60 * 1000, windowMinutes = 30 } = {},
) {
  const atDate = new Date(at);
  if (Number.isNaN(atDate.getTime())) return [];
  const recordingEnd = new Date(
    atDate.getTime() + Math.max(0, Number(durationMs) || 0),
  );
  const nearMs = Math.max(0, Number(windowMinutes) || 0) * 60 * 1000;
  const targetDay = dayKeyOfShanghai(atDate);

  const candidates = [];
  const seen = new Set();

  for (const result of Array.isArray(results) ? results : []) {
    const messageDate = new Date(result?.date);
    if (Number.isNaN(messageDate.getTime())) continue;
    const snippet = String(result?.snippet || '');
    const sender = snippet.match(/^([^\n:：]{1,30})[:：]/)?.[1]?.trim() || null;

    for (const event of parseAnnouncementText(snippet, { messageDate })) {
      if (dayKeyOfShanghai(event.start) !== targetDay) continue;
      const key = `${event.title}|${event.start.toISOString()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const overlap = Math.max(
        0,
        Math.min(event.end.getTime(), recordingEnd.getTime()) -
          Math.max(event.start.getTime(), atDate.getTime()),
      );
      const overlapMin = Math.round(overlap / 60000);
      const containsAt =
        event.start.getTime() <= atDate.getTime() &&
        atDate.getTime() < event.end.getTime();
      const gapMs =
        atDate.getTime() < event.start.getTime()
          ? event.start.getTime() - atDate.getTime()
          : atDate.getTime() >= event.end.getTime()
            ? atDate.getTime() - event.end.getTime()
            : 0;
      const gapMinutes = Math.round(gapMs / 60000);
      const nearby = gapMs > 0 && gapMs <= nearMs;

      const reasons = [];
      let score = 0;
      let timing = 'same_day';

      if (containsAt) {
        score += 55;
        timing = 'contains';
        reasons.push('聊天公告的时间覆盖录制开始');
      } else if (overlapMin > 0) {
        score += 45;
        timing = 'overlap';
        reasons.push(`与录制重叠 ${overlapMin} 分钟`);
      } else if (nearby) {
        score += 30;
        timing = 'near';
        reasons.push(`距录制时间约 ${gapMinutes} 分钟`);
      } else {
        score += 5;
        reasons.push('同一天，但时间不重叠');
      }

      if (event.title) score += 10;
      if (event.location) score += 5;
      if (sender) reasons.push(`公告来自 ${sender}`);

      const confidence = score >= 60 ? 'high' : score >= 40 ? 'medium' : 'low';

      candidates.push({
        id: `chat:${event.start.getTime()}:${event.title || 'untitled'}`,
        summary: event.title,
        start: event.start.toISOString(),
        end: event.end.toISOString(),
        allDay: false,
        location: event.location,
        organizer: sender,
        organizerIsSelf: false,
        status: 'announced',
        kind: 'meeting',
        source: 'dingtalk_chat',
        timing,
        confidence,
        score,
        // A recording that starts *inside* an announced window may be a
        // different session in the same room; only the "recorded just after
        // the announced event" case auto-selects. The user can still pick it.
        autoSelect: timing !== 'contains',
        overlapMinutes: overlapMin,
        gapMinutes,
        reasons,
        attendees: [],
        otherAttendeeCount: 0,
        acceptedAttendeeCount: 0,
        selfDisplayName: null,
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.start.localeCompare(b.start);
  });
  return candidates.slice(0, 3);
}

/**
 * Search DingTalk chat history for the recording day's schedule announcements.
 * Failures are the caller's to swallow: chat history is a bonus, never a
 * blocker for transcription.
 *
 * @param {object} options
 * @param {string|Date} options.at
 * @returns {Promise<object[]>} raw aisearch result rows
 */
export function fetchChatSchedule({ at } = {}) {
  const dayKey = shanghaiDayKey(new Date(at));
  const args = [
    'aisearch',
    'behavior',
    '--types',
    'im',
    '--time-range',
    dayKey,
    '--queries',
    DEFAULT_QUERIES,
    '--format',
    'json',
    '--yes',
  ];
  return new Promise((resolve, reject) => {
    execFile(
      DWS_PATH,
      args,
      {
        timeout: DEFAULT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, HOME: process.env.HOME || '/root' },
      },
      (error, stdout, stderr) => {
        const doc = firstJsonDocument(stdout);
        if (!doc) {
          reject(
            new Error(
              `dws aisearch 调用失败：${
                String(stderr || '').trim() || error?.message || '无输出'
              }`,
            ),
          );
          return;
        }
        if (doc.errorMsg) {
          reject(new Error(`dws aisearch 返回错误：${doc.errorMsg}`));
          return;
        }
        resolve(Array.isArray(doc.result) ? doc.result : []);
      },
    );
  });
}
