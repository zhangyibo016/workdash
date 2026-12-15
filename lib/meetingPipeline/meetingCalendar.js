/**
 * lib/meetingPipeline/meetingCalendar.js — resolve the calendar event that
 * describes a recording, and decide the note's title from it.
 *
 * The upload/record UI can pass a user-confirmed event; when it does not, the
 * pipeline matches one itself from the recording's own start time. Calendar
 * failures never block transcription: they degrade to "no event" and the title
 * falls back to the model-extracted topic.
 *
 * Pure title logic lives here (so it is testable); the network read is
 * injectable for the same reason.
 */

import { listCalendarEvents } from '@/lib/dingtalk/calendarCli';
import {
  buildCalendarCandidates,
  cleanEventTitle,
  pickAutoCalendarEvent,
  sanitizeCalendarEvent,
} from '@/lib/meetings/calendarContext';

const NEAR_WINDOW_MINUTES =
  Number(process.env.MEETING_CALENDAR_NEAR_MINUTES) || 30;
const DEFAULT_DURATION_MS = 60 * 60 * 1000;

/** Recording length from ASR segments, falling back to one hour. */
export function durationMsFromSegments(segments) {
  const list = Array.isArray(segments) ? segments : [];
  const lastEnd = list.reduce((max, segment) => {
    const end = Number(segment?.end);
    return Number.isFinite(end) ? Math.max(max, end) : max;
  }, 0);
  return lastEnd > 0 ? lastEnd * 1000 : DEFAULT_DURATION_MS;
}

/**
 * Note title precedence: user hint > calendar event title > model topic.
 * Returns '' when neither the hint nor the event can carry a title.
 *
 * @param {object} args
 * @param {string} [args.topicHint]
 * @param {object} [args.calendarEvent]
 * @returns {string}
 */
export function preferredMeetingTitle({ topicHint, calendarEvent } = {}) {
  const hint = cleanEventTitle(topicHint, 80);
  if (hint) return hint;
  return cleanEventTitle(calendarEvent?.summary);
}

function dayBounds(at, durationMs) {
  // Pad the query window so an event that starts before the recording or ends
  // after it is still returned by the calendar list call.
  return {
    start: new Date(at.getTime() - 6 * 60 * 60 * 1000).toISOString(),
    end: new Date(at.getTime() + durationMs + 6 * 60 * 60 * 1000).toISOString(),
  };
}

/**
 * Calendar event already attached to the job (UI selection or a previous run).
 * @param {object} job
 * @returns {object|null}
 */
export function storedCalendarEvent(job) {
  const raw = job?.calendarEventJson;
  if (!raw) return null;
  try {
    return sanitizeCalendarEvent(
      typeof raw === 'string' ? JSON.parse(raw) : raw,
    );
  } catch {
    return null;
  }
}

/**
 * Resolve the calendar event for a job, preferring what was already stored.
 * Persists a newly matched event via `save` so replays stay consistent.
 *
 * @param {object} args
 * @param {object} args.job
 * @param {number} [args.durationMs]
 * @param {Function} [args.listEvents] - injectable for tests
 * @param {Function} [args.save] - persists {calendarEventId, calendarEventJson}
 * @returns {Promise<object|null>}
 */
export async function resolveJobCalendarEvent({
  job,
  durationMs = DEFAULT_DURATION_MS,
  listEvents = listCalendarEvents,
  save = null,
} = {}) {
  const stored = storedCalendarEvent(job);
  if (stored) return stored;
  if (process.env.MEETING_CALENDAR_AUTO_MATCH === '0') return null;

  const at = job?.recordedAt ? new Date(job.recordedAt) : null;
  if (!at || Number.isNaN(at.getTime())) return null;

  try {
    const bounds = dayBounds(at, durationMs);
    const result = await listEvents({
      start: bounds.start,
      end: bounds.end,
      limit: 200,
    });
    const candidates = buildCalendarCandidates(result?.events || [], {
      at,
      durationMs,
      windowMinutes: NEAR_WINDOW_MINUTES,
      limit: 8,
    });
    const chosen = pickAutoCalendarEvent(candidates);
    const event = sanitizeCalendarEvent(chosen);
    if (!event) return null;
    await save?.({
      calendarEventId: event.id || null,
      calendarEventJson: event,
    });
    return event;
  } catch (error) {
    console.warn('[meeting-calendar] matching failed; using transcript topic', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
