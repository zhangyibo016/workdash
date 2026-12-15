/** Pure helpers for meeting voiceprint extraction. */

/**
 * Diarization cluster count for a meeting.
 *
 * Always let the sidecar cluster by threshold instead of forcing
 * `attendeeCount + 1`. On real meeting audio, forcing a small cluster count can
 * merge two voices into one long cluster. That cluster then matches one
 * attendee and gets auto-enrolled, contaminating that person's voiceprint with
 * the other speaker. Auto clustering may over-segment, but matching aggregates
 * by person and unknown clusters stay visible as evidence.
 */
export function voiceprintNumSpeakers(_confirmedAttendees) {
  return -1;
}

/**
 * Map confirmed attendee display names to canonical people-note ids.
 * Unresolved names are dropped; they must be created in the people library
 * before a voiceprint can be associated with them.
 */
export function resolveAllowedPersonIds(attendees, directory, resolve) {
  const ids = new Set();
  for (const name of attendees || []) {
    const resolved = resolve(name, directory);
    if (resolved) ids.add(resolved);
  }
  return [...ids];
}
