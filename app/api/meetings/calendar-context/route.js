import { NextResponse } from 'next/server';
import { listCalendarEvents } from '@/lib/dingtalk/calendarCli';
import {
  buildCalendarCandidates,
  isAutoSelectable,
  shanghaiDayKey,
} from '@/lib/meetings/calendarContext';
import {
  chatCandidatesFromResults,
  fetchChatSchedule,
} from '@/lib/meetings/chatSchedule';
import {
  loadPeopleDirectory,
  resolvePersonName,
} from '@/lib/meetings/peopleDirectory';
import { rankCalendarCandidates } from '@/lib/meetings/prefillRanking';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_DURATION_MS = 8 * 60 * 60 * 1000;
// How far a recording may sit from a calendar event and still auto-match.
// 30 minutes covers "hit record a little late/early" without pulling in an
// unrelated event from the same day.
const NEAR_WINDOW_MINUTES = Number(process.env.MEETING_CALENDAR_NEAR_MINUTES) || 30;
// Chat announcements are a fallback source (school events that were never
// booked on the calendar). Set MEETING_CHAT_SCHEDULE=0 to disable the lookup.
const CHAT_SCHEDULE_ENABLED = process.env.MEETING_CHAT_SCHEDULE !== '0';

function dayBounds(at, durationMs) {
  const startKey = shanghaiDayKey(at);
  const endKey = shanghaiDayKey(new Date(at.getTime() + durationMs));
  const start = new Date(`${startKey}T00:00:00+08:00`);
  const end = new Date(`${endKey}T23:59:59+08:00`);
  return { start, end };
}

/**
 * GET /api/meetings/calendar-context?at=<ISO>&durationMs=<ms>
 *
 * Reads the user's own DingTalk calendar for the recording day and returns
 * ranked candidates. When no calendar event covers the recording, it also
 * searches the day's chat announcements (guest lectures, briefings) and merges
 * those candidates in. Calendar/chat failures degrade to whatever is available
 * and must never block transcription.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const atRaw = searchParams.get('at');
  const at = atRaw ? new Date(atRaw) : null;
  if (!at || Number.isNaN(at.getTime())) {
    return NextResponse.json(
      { error: 'at must be a valid ISO timestamp' },
      { status: 400 },
    );
  }

  const requestedDuration = Number(searchParams.get('durationMs'));
  const durationMs = Number.isFinite(requestedDuration)
    ? Math.min(Math.max(requestedDuration, 0), MAX_DURATION_MS)
    : 60 * 60 * 1000;

  const { start, end } = dayBounds(at, durationMs);

  let calendarEvents = [];
  let calendarError = null;
  try {
    const result = await listCalendarEvents({
      start: start.toISOString(),
      end: end.toISOString(),
      limit: 200,
    });
    calendarEvents = result.events || [];
  } catch (error) {
    calendarError = error;
    console.error('[meeting-calendar-context] calendar read failed', {
      at: at.toISOString(),
      error: error instanceof Error ? error.message : String(error),
    });
  }

  let chatCandidates = [];
  let chatDegraded = false;
  if (CHAT_SCHEDULE_ENABLED) {
    try {
      const chatResults = await fetchChatSchedule({ at });
      chatCandidates = chatCandidatesFromResults(chatResults, {
        at,
        durationMs,
        windowMinutes: NEAR_WINDOW_MINUTES,
      });
    } catch (error) {
      chatDegraded = true;
      console.warn('[meeting-calendar-context] chat schedule lookup failed', {
        at: at.toISOString(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const calendarCandidates = buildCalendarCandidates(calendarEvents, {
    at,
    durationMs,
    windowMinutes: NEAR_WINDOW_MINUTES,
    limit: 8,
  });
  const candidates = [...calendarCandidates, ...chatCandidates].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(a.start).localeCompare(String(b.start));
  });

  // Mark calendar display names that exist in the people notes. The card
  // only lets users check known people; unknown names need a new person page.
  let directory = null;
  try {
    directory = await loadPeopleDirectory();
  } catch (error) {
    console.error('[meeting-calendar-context] people directory failed', error);
  }
  const enriched = candidates.map((candidate) => ({
    ...candidate,
    attendees: candidate.attendees.map((person) => {
      const canonicalName = resolvePersonName(person.displayName, directory);
      const known = Boolean(canonicalName);
      return {
        ...person,
        canonicalName,
        known,
        defaultSelected: person.defaultSelected && known,
      };
    }),
  }));

  // The control-console slot is optional. Rules remain authoritative for
  // eligibility; the model only reorders the already-eligible list.
  const ranked = await rankCalendarCandidates({
    candidates: enriched,
    at,
    durationMs,
  });
  // Default selection stays rule-based. The model may reorder the list and
  // explain why, but it must not silently change what gets checked.
  const autoSelect =
    enriched.find(
      (candidate) =>
        candidate.autoSelect !== false && isAutoSelectable(candidate),
    ) || null;

  return NextResponse.json(
    {
      at: at.toISOString(),
      durationMs,
      source: 'dingtalk_calendar',
      degraded: Boolean(calendarError),
      chatDegraded,
      modelRanked: ranked.modelRanked,
      autoSelectId: autoSelect?.id || null,
      candidates: ranked.candidates,
      ...(calendarError
        ? {
            error:
              calendarError instanceof Error
                ? calendarError.message
                : '钉钉日历暂时读不到，仍可手动选择参会人',
          }
        : {}),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
