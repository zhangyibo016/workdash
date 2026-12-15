/**
 * lib/caldav/events.js — Range query over cached CalDAV objects + local events.
 */

import { expandObjectOccurrences } from './parse.js';
import { loadObjectsForRange } from './db.js';
import { parseEventRange, MAX_EVENTS } from './range.js';
import { listLocalEventsForRange } from '@/lib/localCalendar';

export { parseEventRange } from './range.js';

/**
 * parseEventRange only accepts YYYY-MM-DD. MCP callers may legitimately send
 * ISO timestamps (the tool description promises it), so reduce any timestamp
 * to its local calendar day before range parsing. Non-string / unparsable
 * values are passed through untouched so parseEventRange still reports the
 * canonical error.
 */
function normalizeDayString(value) {
  if (typeof value !== 'string') return value;
  const s = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function localEventToOccurrence(event) {
  return {
    id: `local:${event.uid}`,
    uid: event.uid,
    summary: event.summary || '(No title)',
    description: event.description || null,
    location: event.location || null,
    startAt: event.startAt.toISOString(),
    endAt: event.endAt.toISOString(),
    allDay: Boolean(event.allDay),
    status: null,
    calendarName: 'Agent',
    sourceId: 'local',
    href: null,
    isRecurring: false,
    source: 'local',
    organizer: null,
    attendees: [],
  };
}

/**
 * Expand cached CalDAV objects into occurrences for a date range,
 * merged with locally stored agent events.
 * @param {string} from
 * @param {string} to
 */
export async function listExpandedEvents(from, to) {
  const { rangeStart, rangeEnd } = parseEventRange(
    normalizeDayString(from),
    normalizeDayString(to),
  );
  const [objects, localEvents] = await Promise.all([
    loadObjectsForRange(rangeStart, rangeEnd),
    listLocalEventsForRange(rangeStart, rangeEnd).catch((error) => {
      console.error('[calendar/events] local events failed', error);
      return [];
    }),
  ]);

  /** @type {ReturnType<typeof expandObjectOccurrences>} */
  const events = [];
  for (const event of localEvents) {
    events.push(localEventToOccurrence(event));
  }
  for (const object of objects) {
    const occurrences = expandObjectOccurrences(object, rangeStart, rangeEnd);
    for (const occ of occurrences) {
      events.push(occ);
      if (events.length >= MAX_EVENTS) break;
    }
    if (events.length >= MAX_EVENTS) break;
  }

  events.sort(
    (a, b) =>
      new Date(a.startAt).getTime() - new Date(b.startAt).getTime() ||
      String(a.summary).localeCompare(String(b.summary)),
  );

  return {
    from,
    to,
    truncated: events.length >= MAX_EVENTS,
    events,
  };
}
