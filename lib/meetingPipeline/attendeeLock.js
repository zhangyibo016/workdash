/**
 * Pure attendee-merge guard shared by the meeting linker.
 *
 * A meeting whose attendee list was confirmed before transcription is
 * authoritative: the linker may still persist suggestions, but it must never
 * merge inferred people back into the note. Keeping this rule pure makes the
 * "user unchecked someone" regression testable without a DB or an agent.
 */

/**
 * @param {Object} args
 * @param {string[]} [args.existingAttendees]
 * @param {string[]} [args.newAttendees]
 * @param {boolean} [args.attendeesConfirmed]
 * @returns {string[]|null} merged list, or null when nothing should change
 */
export function mergeAttendeesIfUnlocked({
  existingAttendees = [],
  newAttendees = [],
  attendeesConfirmed = false,
}) {
  if (attendeesConfirmed) return null;

  const lowerExisting = new Set(
    existingAttendees.map((name) => String(name).toLowerCase()),
  );
  const merged = [...existingAttendees];
  for (const name of newAttendees) {
    const key = String(name).toLowerCase();
    if (!lowerExisting.has(key)) {
      merged.push(name);
      lowerExisting.add(key);
    }
  }
  return merged.length !== existingAttendees.length ? merged : null;
}