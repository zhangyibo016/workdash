/**
 * lib/meetings/calendarContext.js — turn DingTalk calendar events into
 * meeting-prefill candidates.
 *
 * Pure functions only: no network, no DB, no React. The API route calls
 * `listCalendarEvents`, then this module ranks the results. Keeping it pure
 * means the matching rules are testable without a live DingTalk session.
 *
 * Design boundary:
 *   - Rules do the hard filtering and ranking here.
 *   - The model may later re-rank ambiguous candidates, but it never gets to
 *     call a personal time block a meeting or turn "invited" into "attended".
 */

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

const UNTITLED = new Set(['', '新建日程', 'new event', 'untitled']);

function parseTime(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const text = String(value).trim();
  if (!text) return null;
  // Date-only values are Shanghai wall-clock days, not UTC midnights.
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const date = new Date(`${text}T00:00:00+08:00`);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function eventRange(event) {
  const startText = event?.start;
  const endText = event?.end;
  const startIsDateOnly =
    typeof startText === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startText);
  const endIsDateOnly =
    typeof endText === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(endText);

  const start = parseTime(startText);
  if (!start) return null;

  let end = parseTime(endText);
  if (endIsDateOnly && typeof endText === 'string') {
    end = new Date(`${endText}T23:59:59+08:00`);
  }
  if (!end || end.getTime() <= start.getTime()) {
    end = new Date(start.getTime() + 60 * 60 * 1000);
  }

  return {
    start,
    end,
    allDay: Boolean(event?.allDay) || startIsDateOnly,
  };
}

export function shanghaiDayKey(value) {
  const date = value instanceof Date ? value : parseTime(value);
  if (!date) return null;
  return new Date(date.getTime() + SHANGHAI_OFFSET_MS)
    .toISOString()
    .slice(0, 10);
}

export function overlapMinutes(aStart, aEnd, bStart, bEnd) {
  const start = Math.max(aStart.getTime(), bStart.getTime());
  const end = Math.min(aEnd.getTime(), bEnd.getTime());
  return end > start ? Math.round((end - start) / 60000) : 0;
}

function normalizeAttendees(event) {
  const list = Array.isArray(event?.attendees) ? event.attendees : [];
  return list
    .map((person) => ({
      displayName: String(person?.displayName || '').trim(),
      userId: person?.userId ? String(person.userId) : null,
      optional: Boolean(person?.optional),
      responseStatus: String(person?.responseStatus || 'unknown')
        .trim()
        .toLowerCase(),
      self: Boolean(person?.self),
    }))
    .filter((person) => person.displayName);
}

function normalizedSummary(event) {
  return String(event?.summary || '').trim();
}

function titleIsUsable(summary) {
  return Boolean(summary) && !UNTITLED.has(summary.toLowerCase());
}

/**
 * Rank calendar events against a recording window.
 *
 * @param {object[]} events - `compactEvent` shaped events from calendarCli.
 * @param {object} options
 * @param {string|Date} options.at - recording start.
 * @param {number} [options.durationMs] - recording length, default 1 hour.
 * @param {number} [options.windowMinutes] - "nearby" threshold, default 30.
 *   A recording that starts within half an hour of an event window still
 *   counts as a plausible match; farther same-day events stay low confidence.
 * @param {number} [options.limit] - max candidates, default 8.
 * @returns {object[]} candidates, best first.
 */
export function buildCalendarCandidates(
  events,
  { at, durationMs = 60 * 60 * 1000, windowMinutes = 30, limit = 8 } = {},
) {
  const atDate = parseTime(at);
  if (!atDate) return [];
  const recordingEnd = new Date(
    atDate.getTime() + Math.max(0, Number(durationMs) || 0),
  );
  const nearMs = Math.max(0, Number(windowMinutes) || 0) * 60 * 1000;

  const candidates = [];
  for (const event of Array.isArray(events) ? events : []) {
    const status = String(event?.status || '')
      .trim()
      .toLowerCase();
    if (status === 'cancelled' || status === 'canceled') continue;

    const range = eventRange(event);
    if (!range) continue;

    const summary = normalizedSummary(event);
    const sameDay =
      shanghaiDayKey(range.start) === shanghaiDayKey(atDate) ||
      shanghaiDayKey(range.end) === shanghaiDayKey(atDate);
    const overlap = overlapMinutes(
      range.start,
      range.end,
      atDate,
      recordingEnd,
    );
    const containsAt =
      range.start.getTime() <= atDate.getTime() &&
      atDate.getTime() < range.end.getTime();
    // Distance to the event window (0 while inside it). A recording that
    // starts shortly after a meeting ended, or before one begins, is still a
    // plausible match — people often hit record late.
    const gapMs =
      atDate.getTime() < range.start.getTime()
        ? range.start.getTime() - atDate.getTime()
        : atDate.getTime() >= range.end.getTime()
          ? atDate.getTime() - range.end.getTime()
          : 0;
    const gapMinutes = Math.round(gapMs / 60000);
    const nearby = gapMs > 0 && gapMs <= nearMs;

    if (!containsAt && overlap === 0 && !nearby && !sameDay) continue;

    const attendees = normalizeAttendees(event);
    const self = attendees.find((person) => person.self) || null;
    const organizer = String(event?.organizer || '').trim() || null;
    const organizerIsSelf = Boolean(
      organizer &&
      self &&
      organizer.toLowerCase() === self.displayName.toLowerCase(),
    );
    const others = attendees.filter(
      (person) => !person.self && person.responseStatus !== 'declined',
    );
    const accepted = others.filter(
      (person) => !person.optional && person.responseStatus === 'accepted',
    );

    let kind = 'unknown';
    if (others.length > 0) kind = 'meeting';
    else if (organizer && !organizerIsSelf) kind = 'invited';
    else if (attendees.length > 0 || organizerIsSelf) kind = 'personal_block';

    const reasons = [];
    let score = 0;
    let timing = 'same_day';

    if (containsAt) {
      score += 50;
      timing = 'contains';
      reasons.push('时间覆盖录制开始');
    } else if (overlap > 0) {
      score += 40;
      timing = 'overlap';
      reasons.push(`与录制重叠 ${overlap} 分钟`);
    } else if (nearby) {
      score += 25;
      timing = 'near';
      reasons.push(`距录制时间约 ${gapMinutes} 分钟`);
    } else if (sameDay) {
      score += 5;
      reasons.push('同一天，但时间不重叠');
    }

    if (kind === 'meeting') {
      score += 30;
      reasons.push(`日程里有 ${others.length} 位其他参与者`);
    } else if (kind === 'invited') {
      score += 20;
      reasons.push('组织者不是自己');
    } else if (kind === 'personal_block') {
      score -= 15;
      reasons.push('只有自己，可能只是个人时间块');
    }

    if (accepted.length > 0) {
      score += Math.min(10, accepted.length * 2);
      reasons.push(`${accepted.length} 位已接受`);
    }

    if (titleIsUsable(summary)) {
      score += 5;
    } else {
      score -= 20;
      reasons.push('标题为空或未命名');
    }

    if (range.allDay) {
      score -= 10;
      reasons.push('全天日程，不提供具体时间');
    }

    const confidence = score >= 75 ? 'high' : score >= 45 ? 'medium' : 'low';

    candidates.push({
      id:
        event?.id ||
        event?.iCalUID ||
        `${summary}-${range.start.toISOString()}`,
      summary: titleIsUsable(summary) ? summary : '',
      start: range.start.toISOString(),
      end: range.end.toISOString(),
      allDay: range.allDay,
      location: event?.location ? String(event.location) : null,
      organizer,
      organizerIsSelf,
      status,
      kind,
      timing,
      confidence,
      score,
      overlapMinutes: overlap,
      gapMinutes,
      reasons,
      attendees: attendees
        .filter((person) => person.self || person.responseStatus !== 'declined')
        .map((person) => ({
          ...person,
          defaultSelected:
            !person.self &&
            !person.optional &&
            person.responseStatus === 'accepted',
        })),
      otherAttendeeCount: others.length,
      acceptedAttendeeCount: accepted.length,
      selfDisplayName: self?.displayName || null,
    });
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.start.localeCompare(b.start);
  });

  return candidates.slice(0, Math.max(1, Number(limit) || 8));
}

export function isAutoSelectable(candidate) {
  if (!candidate) return false;
  if (candidate.kind === 'personal_block') return false;
  if (candidate.confidence === 'low') return false;
  return (
    candidate.timing === 'contains' ||
    candidate.timing === 'overlap' ||
    candidate.timing === 'near'
  );
}
const UNUSABLE_TITLE_RE =
  /^(?:新建日程|新日程|未命名|无标题|会议|讨论|约会议|new event|untitled|meeting|discussion|test|test event)$/i;
const TITLE_LABEL_RE =
  /^(?:会议主题|会议名称|主题|会议|meeting(?:\s+topic)?|subject|title)\s*[：:]\s*/i;
const LEADING_DATE_RE =
  /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?\s*(?:[（(]?(?:周|星期)[一二三四五六日天][)）]?)?\s*/;
const LEADING_TIME_RE = /^\d{1,2}:\d{2}\s*(?:[-–—~]\s*\d{1,2}:\d{2})?\s*/;
const TRAILING_RANGE_RE =
  /\s*[（(]?\d{1,2}:\d{2}\s*[-–—~]\s*\d{1,2}:\d{2}[)）]?\s*$/;
const MAX_TITLE_CHARS = 60;

/**
 * Turn a raw calendar/chat title into a usable note title.
 *
 * Calendar titles are often decorated ("会议：周会", "2026-12-10 14:00 1:1",
 * "【讲座】Human connection") and sometimes placeholder junk. Returns '' when
 * the title cannot carry meaning, so callers fall back to the transcript topic.
 *
 * @param {string} summary
 * @param {number} [maxChars]
 * @returns {string}
 */
export function cleanEventTitle(summary, maxChars = MAX_TITLE_CHARS) {
  let text = String(summary ?? '')
    .replace(/[*_`]/g, '')
    // Brackets are decoration, but removing them outright would glue the
    // words around them together ("【讲座】Human" → "讲座Human").
    .replace(/[【】\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  text = text.replace(TITLE_LABEL_RE, '');
  text = text.replace(LEADING_DATE_RE, '');
  text = text.replace(LEADING_TIME_RE, '');
  text = text.replace(TRAILING_RANGE_RE, '');
  // A leading separator left behind by the strips above is decoration.
  text = text.replace(/^[-–—~:：、,，|]+\s*/, '').trim();
  if (!text || UNUSABLE_TITLE_RE.test(text)) return '';
  // "2026-12-10" or "14:00" alone is not a title.
  if (/^(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}:\d{2})$/.test(text)) {
    return '';
  }
  if (text.length > maxChars) text = `${text.slice(0, maxChars).trim()}…`;
  return text;
}

function formatEventTime(start, end) {
  const startDate = start ? new Date(start) : null;
  const endDate = end ? new Date(end) : null;
  if (!startDate || Number.isNaN(startDate.getTime())) return '';
  const startText = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(startDate);
  if (!endDate || Number.isNaN(endDate.getTime())) return startText;
  const endText = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(endDate);
  return `${startText}–${endText}`;
}

/**
 * Compact calendar context injected into the clean/summary prompts.
 *
 * Kept to a few lines on purpose: it should disambiguate names and the meeting
 * identity, not become a second source of truth. Participants are explicitly
 * labelled as hints so the model never promotes them to attendees.
 *
 * @param {object} event - stored calendar event ({summary,start,end,location,attendees,source})
 * @param {'zh'|'en'} [language]
 * @returns {string}
 */
export function calendarContextBlock(event, language = 'zh') {
  if (!event) return '';
  const title =
    cleanEventTitle(event.summary) || String(event.summary || '').trim();
  if (!title) return '';
  const time = formatEventTime(event.start, event.end);
  const names = (Array.isArray(event.attendees) ? event.attendees : [])
    .map((person) =>
      typeof person === 'string'
        ? person
        : person?.displayName || person?.canonicalName || '',
    )
    .map((name) => String(name || '').trim())
    .filter(Boolean)
    .slice(0, 8);
  const source =
    event.source === 'dingtalk_chat'
      ? language === 'en'
        ? 'DingTalk chat announcement'
        : '钉钉消息公告'
      : language === 'en'
        ? 'DingTalk calendar'
        : '钉钉日程';

  if (language === 'en') {
    const lines = [`Calendar: ${title}`, `Source: ${source}`];
    if (time) lines.push(`Time: ${time} (Asia/Shanghai)`);
    if (event.location) lines.push(`Location: ${event.location}`);
    if (names.length) {
      lines.push(
        `Calendar participants: ${names.join(', ')} (hint only — unconfirmed)`,
      );
    }
    return lines.join('\n');
  }

  const lines = [`会议日程：${title}`, `来源：${source}`];
  if (time) lines.push(`时间：${time}（上海）`);
  if (event.location) lines.push(`地点：${event.location}`);
  if (names.length) {
    lines.push(`日程参与者：${names.join('、')}（仅提示，未确认）`);
  }
  return lines.join('\n');
}

/** Keep only the fields the pipeline and note need; drop provider noise. */
export function sanitizeCalendarEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const summary = String(event.summary || '').trim();
  const start = event.start ? String(event.start) : '';
  const startDate = start ? new Date(start) : null;
  if (!summary || !startDate || Number.isNaN(startDate.getTime())) return null;
  const attendees = (Array.isArray(event.attendees) ? event.attendees : [])
    .map((person) =>
      typeof person === 'string'
        ? { displayName: String(person).trim() }
        : {
            displayName: String(person?.displayName || '').trim(),
            canonicalName: String(person?.canonicalName || '').trim() || null,
          },
    )
    .filter((person) => person.displayName)
    .slice(0, 50);
  return {
    id: event.id ? String(event.id) : null,
    summary,
    start: startDate.toISOString(),
    end: event.end ? String(event.end) : null,
    location: event.location ? String(event.location) : null,
    source:
      event.source === 'dingtalk_chat' ? 'dingtalk_chat' : 'dingtalk_calendar',
    kind: event.kind ? String(event.kind) : null,
    confidence: event.confidence ? String(event.confidence) : null,
    timing: event.timing ? String(event.timing) : null,
    attendees,
  };
}

/**
 * Pick the calendar event a recording should be titled after. Only candidates
 * the prefill card would auto-select (time-adjacent, not a personal block) are
 * eligible; low confidence is never auto-applied.
 *
 * @param {object[]} candidates - buildCalendarCandidates output
 * @returns {object|null}
 */
export function pickAutoCalendarEvent(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  return list.find((candidate) => isAutoSelectable(candidate)) || null;
}
