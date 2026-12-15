/**
 * Meeting voiceprint extraction.
 *
 * After a meeting is transcribed, the local ASR sidecar can diarize the
 * recording and compare each speaker cluster with the people-linked voiceprint
 * store. Only high-confidence clusters belonging to a confirmed attendee are
 * appended automatically; unknown clusters are returned for a human to label.
 *
 * This module is deliberately best-effort: a missing sidecar, old recording, or
 * bad model must never fail the meeting job.
 */

import { Readable } from 'node:stream';
import { Agent, fetch as undiciFetch } from 'undici';
import { presignObject } from '@/lib/meetingPipeline/storage';
import {
  loadPeopleDirectory,
  resolvePersonName,
} from '@/lib/meetings/peopleDirectory';
import { getSetting } from '@/lib/settings/resolve';
import { buildAttendeeDetection } from '@/lib/meetings/attendeeDetection';
import { sidecarUrl } from '@/lib/meetings/asrSidecar';
import {
  resolveAllowedPersonIds as resolveAllowedIds,
  voiceprintNumSpeakers as numSpeakersFor,
} from '@/lib/meetings/voiceprintParams';

// Diarization is CPU-bound and can legitimately outlast undici's default
// 300s headers timeout on a long meeting.
const DIARIZE_DISPATCHER = new Agent({
  headersTimeout: 0,
  bodyTimeout: 0,
  connectTimeout: 15000,
});

function audioFilesForJob(job) {
  if (Array.isArray(job?.audioFiles) && job.audioFiles.length) {
    return job.audioFiles
      .filter((file) => file?.key)
      .map((file, index) => ({ ...file, index: file.index ?? index }));
  }
  if (job?.audioKey) {
    return [
      {
        key: job.audioKey,
        name: job.audioName || 'audio',
        size: job.audioSize || 0,
        index: 0,
      },
    ];
  }
  return [];
}

async function diarizeFile(
  file,
  { allowedIds, selfIds, numSpeakers, sourceId },
) {
  const url = await presignObject(file.key, 60 * 60);
  const download = await fetch(url);
  if (!download.ok || !download.body) {
    throw new Error(
      `could not download meeting audio: HTTP ${download.status}`,
    );
  }

  const params = new URLSearchParams({
    num_speakers: String(numSpeakers),
    cluster_threshold: '0.7',
    // Learning waits for the user to confirm in the meeting drawer, so the
    // pipeline only proposes a sample here.
    enroll: 'false',
    pending_enroll: 'true',
    allowed_person_ids: allowedIds.join(','),
    // Match within the confirmed attendee list (+ the user themself) only;
    // never against the whole people library.
    match_person_ids: allowedIds.join(','),
    self_person_ids: selfIds.join(','),
    min_cluster_seconds: '8',
    source_id: sourceId,
  });
  const response = await undiciFetch(
    `${sidecarUrl('/v1/speaker/diarize')}?${params.toString()}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Readable.fromWeb(download.body),
      duplex: 'half',
      dispatcher: DIARIZE_DISPATCHER,
    },
  );
  const raw = await response.text();
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = { detail: raw.slice(0, 400) };
  }
  if (!response.ok) {
    throw new Error(
      `voiceprint diarization HTTP ${response.status}: ${
        payload?.detail || raw.slice(0, 300)
      }`,
    );
  }
  return payload;
}

/**
 * Run diarization over every audio file of a meeting.
 *
 * @param {object} args
 * @param {string} args.jobId
 * @param {object} args.job
 * @param {string[]} args.confirmedAttendees
 * @returns {Promise<object>}
 */
export async function extractMeetingVoiceprints({
  jobId,
  job,
  confirmedAttendees = [],
}) {
  const files = audioFilesForJob(job);
  if (!files.length) {
    return { skipped: 'no_audio' };
  }

  const directory = await loadPeopleDirectory().catch(() => null);
  const selfName = await getSetting('identity.name').catch(() => '');
  const selfAliases = await getSetting('identity.aliases').catch(() => []);
  const attendeeNames = Array.isArray(confirmedAttendees)
    ? confirmedAttendees
    : [];
  const attendeeIds = directory
    ? resolveAllowedIds(attendeeNames, directory, resolvePersonName)
    : [];
  const selfNames = [
    selfName,
    ...(Array.isArray(selfAliases) ? selfAliases : []),
  ].filter(Boolean);
  const selfIds = directory
    ? resolveAllowedIds(selfNames, directory, resolvePersonName)
    : [];
  // The user is deliberately never an attendee, but their own voiceprint may
  // still learn from their own meetings. Detection excludes self separately.
  const allowedIds = [...new Set([...attendeeIds, ...selfIds])];
  if (!allowedIds.length) {
    // Unresolved names must not be guessed into a biometric record.
    return { skipped: 'no_resolved_attendees' };
  }
  const detectionAttendeeIds = attendeeIds.filter(
    (id) => !selfIds.includes(id),
  );
  const numSpeakers = numSpeakersFor(confirmedAttendees);

  const results = [];
  const filePending = [];
  for (const file of files) {
    const result = await diarizeFile(file, {
      allowedIds,
      selfIds,
      numSpeakers,
      sourceId: jobId,
    });
    const fileName = file.name || file.key;
    results.push({
      file: fileName,
      index: file.index,
      audio_seconds: result.audio_seconds,
      clusters: result.clusters || [],
      segments: result.segments || [],
    });
    for (const row of result.pending_enrollments || []) {
      filePending.push({ ...row, file: row.file || fileName });
    }
  }

  const candidateFiles = new Map();
  for (const result of results) {
    for (const cluster of result.clusters || []) {
      if (cluster.pending_candidate_id) {
        candidateFiles.set(cluster.pending_candidate_id, result.file);
      }
    }
  }
  const pendingProposals = await fetchPendingEnrollments(jobId);
  const pendingFallback = filePending.length
    ? filePending
    : results.flatMap((result) =>
        (result.clusters || [])
          .filter((cluster) => cluster.pending_enroll)
          .map((cluster) => ({
            candidate_id: cluster.pending_candidate_id,
            person_id: cluster.person_id,
            display_name: cluster.display_name,
            score: cluster.score,
            margin: cluster.margin,
            duration_seconds: cluster.duration,
            file: result.file,
            cluster: cluster.cluster,
            start: cluster.start,
            end: cluster.end,
          })),
      );
  const titleById = new Map(
    (directory?.people || []).map((person) => [
      person.name,
      person.displayName || person.name,
    ]),
  );
  const pendingEnrollments = dedupePending(
    (pendingProposals ?? pendingFallback).map((row) => ({
      ...row,
      display_name:
        titleById.get(row.person_id) || row.display_name || row.person_id,
      file: row.file || candidateFiles.get(row.candidate_id) || null,
    })),
  );
  const matches = results.flatMap((result) =>
    (result.clusters || [])
      .filter((cluster) => cluster.matched)
      .map((cluster) => ({
        file: result.file,
        person_id: cluster.person_id,
        display_name: cluster.display_name,
        score: cluster.score,
        enrolled: cluster.enrolled,
      })),
  );
  // Calendar + voiceprint attendee evidence. `confirmed` comes from the
  // user-confirmed calendar list; `detected` comes from audio. Neither side
  // overwrites the note automatically — the drawer lets the user apply it.
  const attendeeDetection = buildAttendeeDetection({
    results,
    attendeeIds: detectionAttendeeIds,
    selfIds,
    people: directory?.people || [],
  });

  return {
    ok: true,
    at: new Date().toISOString(),
    files: files.length,
    allowed_person_ids: allowedIds,
    attendee_person_ids: detectionAttendeeIds,
    self_person_ids: selfIds,
    attendee_detection: attendeeDetection,
    pending_enrollments: pendingEnrollments,
    matches,
    results,
  };
}

function dedupePending(rows) {
  const byCandidate = new Map();
  for (const row of rows) {
    if (!row?.candidate_id) continue;
    byCandidate.set(row.candidate_id, row);
  }
  return [...byCandidate.values()];
}

async function fetchPendingEnrollments(jobId) {
  if (!jobId) return null;
  try {
    const response = await fetch(
      `${sidecarUrl('/v1/speaker/pending')}?source_id=${encodeURIComponent(jobId)}`,
      { cache: 'no-store' },
    );
    if (!response.ok) return null;
    const payload = await response.json();
    return Array.isArray(payload?.pending) ? payload.pending : null;
  } catch {
    return null;
  }
}
