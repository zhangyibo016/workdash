import { computeNowClass } from '@/lib/yungu/currentClass';

/**
 * Resolve the course subject for a recording from the yungu timetable snapshot.
 *
 * The recording is filed under the lesson that was in progress when recording
 * STARTED, not when it stopped: a clip that runs into the break (or into the
 * next lesson) still belongs to the class it was started in.
 *
 * No guessing: when the snapshot has no class at that moment we return the
 * reason and no subject, so the UI can show a hint and let the user choose.
 */

const REASONS = {
  'in-class': 'in-class',
  'no-data': 'no-schedule-data',
  'no-class': 'no-class-today',
  upcoming: 'before-class',
  done: 'after-class',
};

export function normalizeSubjectName(value) {
  return String(value ?? '').trim();
}

/**
 * Comparison key that ignores the punctuation the two sources disagree on:
 * the timetable gives `荣誉物理 I` / `S Academic English 1`, while the vault
 * folders are `荣誉物理-I` / `S-Academic-English-1-I`.
 */
export function normalizeSubjectKey(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s\-_./·:：()（）]/g, '');
}

function aliasTarget(courseName, aliases) {
  const raw = normalizeSubjectName(courseName);
  if (!raw || !aliases || typeof aliases !== 'object') return null;
  if (typeof aliases[raw] === 'string') return aliases[raw];
  const key = normalizeSubjectKey(raw);
  for (const [from, to] of Object.entries(aliases)) {
    if (normalizeSubjectKey(from) === key && typeof to === 'string') return to;
  }
  return null;
}

/**
 * Match a timetable course name to a subject folder.
 *
 * Order: explicit mapping → exact key → folder with an extra level suffix.
 * The suffix rule exists because the timetable omits the level that the
 * folder carries (`S Academic English 1` → `S-Academic-English-1-I`).
 */
export function matchSubjectFolder(courseName, subjects = [], aliases = {}) {
  const raw = normalizeSubjectName(courseName);
  if (!raw) return null;
  const available = Array.isArray(subjects) ? subjects : [];
  const key = normalizeSubjectKey(raw);
  if (!key) return null;

  const mapped = aliasTarget(raw, aliases);
  if (mapped) {
    const hit = available.find(
      (name) =>
        normalizeSubjectName(name) === normalizeSubjectName(mapped) ||
        normalizeSubjectKey(name) === normalizeSubjectKey(mapped),
    );
    if (hit) return hit;
  }

  const exact = available.find((name) => normalizeSubjectKey(name) === key);
  if (exact) return exact;

  const suffixed = available.find((name) => {
    const folderKey = normalizeSubjectKey(name);
    if (!folderKey.startsWith(key)) return false;
    return /^[ivx]+$/.test(folderKey.slice(key.length));
  });
  return suffixed || null;
}

function courseInfo(entry) {
  if (!entry) return null;
  return {
    name: normalizeSubjectName(entry.name) || null,
    start: entry.start ?? null,
    end: entry.end ?? null,
    location: entry.location ?? null,
  };
}

/**
 * @param {object} schedule yungu schedule snapshot (`days[].entries[]`)
 * @param {Date} at recording start time
 * @param {string[]} subjects available subject folder names
 */
export function resolveSubjectForRecording(
  schedule,
  at = new Date(),
  subjects = [],
  aliases = {},
) {
  const info = computeNowClass(schedule, at);
  const current = courseInfo(info.current);
  const next = courseInfo(info.next) || courseInfo(info.tomorrow);
  const available = Array.isArray(subjects) ? subjects : [];

  if (!current) {
    return {
      state: info.state,
      today: info.today ?? null,
      dayName: info.dayName ?? null,
      reason: REASONS[info.state] || 'no-schedule-data',
      courseName: null,
      subject: null,
      matched: false,
      start: null,
      end: null,
      location: null,
      next,
    };
  }

  const courseName = current.name;
  const subject = courseName
    ? matchSubjectFolder(courseName, available, aliases)
    : null;

  return {
    state: info.state,
    today: info.today ?? null,
    dayName: info.dayName ?? null,
    reason: courseName ? 'in-class' : 'course-unnamed',
    courseName,
    subject,
    matched: Boolean(subject),
    start: current.start,
    end: current.end,
    location: current.location,
    next,
  };
}
