/**
 * Attach diarized speaker names to the ASR transcript.
 *
 * The local sidecar returns two independent things for a meeting recording:
 *   - ASR turns cut by VAD, each with `{ start, end, text }`;
 *   - diarization segments with `{ cluster, start, end }` plus one cluster
 *     summary per speaker (`person_id` / `display_name` when the voiceprint
 *     matched a confirmed attendee).
 *
 * This module aligns the two by temporal overlap. It is a pure function so the
 * pipeline can label the transcript before the clean pass without pulling in
 * the sidecar or the people directory.
 *
 * Only the part of the audio that diarization actually covered gets labels;
 * turns outside that window stay unlabeled instead of being guessed.
 */

const MIN_OVERLAP_SECONDS = 0.25;
// A VAD turn that spans several diarization clusters cannot be split into
// words, so attributing it to the majority speaker would be a guess. Only
// label turns that are mostly covered by one speaker.
const MIN_DOMINANCE_RATIO = 0.6;

function labelForUnknown(cluster, unknownLabels) {
  if (!unknownLabels.has(cluster)) {
    unknownLabels.set(cluster, `说话人${unknownLabels.size + 1}`);
  }
  return unknownLabels.get(cluster);
}

/** Cluster id → display label, preferring a confirmed voiceprint match. */
export function buildClusterLabels(diarization) {
  const labels = new Map();
  const unknownLabels = new Map();
  const clusters = Array.isArray(diarization?.clusters)
    ? diarization.clusters
    : [];
  const summaries = new Map();
  for (const cluster of clusters) {
    if (cluster?.cluster === undefined || cluster?.cluster === null) continue;
    summaries.set(cluster.cluster, cluster);
  }

  const labelFor = (id) => {
    const summary = summaries.get(id);
    if (summary?.matched && summary.display_name) {
      return summary.display_name;
    }
    return labelForUnknown(id, unknownLabels);
  };

  // Number unknown voices in the order they are first heard, so a transcript
  // never starts at "说话人3" just because of cluster-id ordering.
  const segments = Array.isArray(diarization?.segments)
    ? diarization.segments
    : [];
  for (const segment of segments) {
    const id = segment?.cluster;
    if (id === undefined || id === null || labels.has(id)) continue;
    labels.set(id, labelFor(id));
  }
  for (const id of summaries.keys()) {
    if (!labels.has(id)) labels.set(id, labelFor(id));
  }
  return labels;
}

function bestClusterFor(segment, diarizationSegments) {
  const start = Number(segment.start);
  const end = Number(segment.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return null;
  }
  const byCluster = new Map();
  for (const row of diarizationSegments) {
    const rStart = Number(row.start);
    const rEnd = Number(row.end);
    if (!Number.isFinite(rStart) || !Number.isFinite(rEnd)) continue;
    const overlap = Math.min(end, rEnd) - Math.max(start, rStart);
    if (overlap <= 0) continue;
    byCluster.set(row.cluster, (byCluster.get(row.cluster) || 0) + overlap);
  }
  let best = null;
  let bestOverlap = 0;
  for (const [cluster, overlap] of byCluster) {
    if (overlap > bestOverlap) {
      best = cluster;
      bestOverlap = overlap;
    }
  }
  if (best === null) return null;
  const duration = end - start;
  if (
    bestOverlap < MIN_OVERLAP_SECONDS ||
    bestOverlap / duration < MIN_DOMINANCE_RATIO
  ) {
    return null;
  }
  return best;
}

function needsSpace(left, right) {
  if (!left || !right) return false;
  return /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right);
}

/**
 * Build a transcript whose paragraphs start with the speaker's name.
 *
 * @param {object} args
 * @param {Array<{start:number,end:number,text:string}>} args.asrSegments
 * @param {object} args.diarization - `{ clusters, segments }` from the sidecar
 * @returns {string|null} null when no turn could be attributed
 */
export function labelTranscriptWithSpeakers({ asrSegments, diarization } = {}) {
  const turns = Array.isArray(asrSegments)
    ? asrSegments.filter((s) => s?.text)
    : [];
  const diarizationSegments = Array.isArray(diarization?.segments)
    ? diarization.segments
    : [];
  if (!turns.length || !diarizationSegments.length) return null;

  const labels = buildClusterLabels(diarization);
  // Renumber unknown speakers in the order they actually speak in the labeled
  // transcript, so readers see 说话人1, 说话人2, ... instead of gaps left by
  // cluster ids that never produced a labeled turn.
  const emittedUnknown = new Map();
  const labelForCluster = (cluster) => {
    const preset = labels.get(cluster);
    if (preset && !/^说话人\d+$/.test(preset)) return preset;
    if (!emittedUnknown.has(cluster)) {
      emittedUnknown.set(cluster, `说话人${emittedUnknown.size + 1}`);
    }
    return emittedUnknown.get(cluster);
  };
  const paragraphs = [];
  let current = null;
  let attributed = 0;

  const flush = () => {
    if (!current) return;
    const prefix = current.label ? `${current.label}：` : '';
    paragraphs.push(`${prefix}${current.text}`.trim());
    current = null;
  };

  for (const turn of turns) {
    const text = String(turn.text || '').trim();
    if (!text) continue;
    const cluster = bestClusterFor(turn, diarizationSegments);
    const label = cluster === null ? null : labelForCluster(cluster);
    if (label) attributed += 1;
    if (current && current.label === label) {
      current.text = `${current.text}${needsSpace(current.text, text) ? ' ' : ''}${text}`;
    } else {
      flush();
      current = { label, text };
    }
  }
  flush();

  if (!attributed || !paragraphs.length) return null;
  return paragraphs.join('\n\n');
}
