/**
 * Pure helpers for turning meeting diarization matches into attendee evidence.
 *
 * Voiceprints answer "whose voice was heard"; the confirmed calendar list
 * answers "who could have been in the meeting". Keeping both signals separate
 * is important: a confirmed attendee who was silent is not proof of absence,
 * and an extra voice is not proof that someone should be added to the note.
 * The result is therefore evidence for a human decision, never an automatic
 * attendee write.
 */

function round(value, digits = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

function uniqueIds(values) {
  const seen = new Set();
  const result = [];
  for (const value of values || []) {
    const id = String(value || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function titleMap(people) {
  const map = new Map();
  for (const person of people || []) {
    if (!person?.name) continue;
    map.set(person.name, person.displayName || person.name);
  }
  return map;
}

function addCluster(byPerson, cluster, file) {
  const personId = String(cluster.person_id || '').trim();
  if (!personId) return;

  const score = Number(cluster.score) || 0;
  const duration = Number(cluster.duration) || 0;
  const current = byPerson.get(personId) || {
    person_id: personId,
    display_name: cluster.display_name || personId,
    score: 0,
    duration: 0,
    clusters: 0,
    files: new Set(),
  };

  current.display_name =
    current.display_name || cluster.display_name || personId;
  current.score = Math.max(current.score, score);
  current.duration += duration;
  current.clusters += 1;
  if (file) current.files.add(file);
  byPerson.set(personId, current);
}

function personRow(row, titles) {
  return {
    person_id: row.person_id,
    display_name:
      titles.get(row.person_id) || row.display_name || row.person_id,
    score: round(row.score, 4),
    duration_seconds: round(row.duration, 2),
    clusters: row.clusters,
    files: [...row.files],
  };
}

/**
 * @param {object} args
 * @param {Array<{file?: string, clusters?: Array<object>}>} args.results
 * @param {string[]} args.attendeeIds canonical people-note ids from the
 *   confirmed attendee list
 * @param {string[]} args.selfIds canonical ids for the user themself
 * @param {Array<{name: string, displayName?: string}>} args.people people
 *   directory rows
 * @returns {object} attendee evidence
 */
export function buildAttendeeDetection({
  results = [],
  attendeeIds = [],
  selfIds = [],
  people = [],
} = {}) {
  const self = new Set(uniqueIds(selfIds));
  const confirmed = uniqueIds(attendeeIds).filter((id) => !self.has(id));
  const confirmedSet = new Set(confirmed);
  const titles = titleMap(people);
  const byPerson = new Map();

  for (const result of results || []) {
    for (const cluster of result?.clusters || []) {
      // Voices that match nobody in the confirmed attendee scope (an extra
      // third person, noise, or a very short fragment) are deliberately
      // ignored: they are not evidence about the attendee list.
      if (!cluster?.matched || !cluster?.person_id) continue;
      if (self.has(String(cluster.person_id))) continue;
      addCluster(byPerson, cluster, result?.file);
    }
  }

  const confirmedRows = confirmed.map((personId) => {
    const hit = byPerson.get(personId);
    return {
      person_id: personId,
      display_name: titles.get(personId) || hit?.display_name || personId,
      detected: Boolean(hit),
      score: hit ? round(hit.score, 4) : null,
      duration_seconds: hit ? round(hit.duration, 2) : 0,
      clusters: hit?.clusters || 0,
      files: hit ? [...hit.files] : [],
    };
  });
  confirmedRows.sort((a, b) => {
    if (a.detected !== b.detected) return a.detected ? -1 : 1;
    return a.display_name.localeCompare(b.display_name);
  });

  const detected = [...byPerson.values()]
    .map((row) => ({
      ...personRow(row, titles),
      in_confirmed: confirmedSet.has(row.person_id),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.duration_seconds - a.duration_seconds ||
        a.display_name.localeCompare(b.display_name),
    );

  return {
    confirmed: confirmedRows,
    detected,
    missing: confirmedRows.filter((row) => !row.detected),
    extra: detected.filter((row) => !row.in_confirmed),
  };
}
