/**
 * Auto-import class summaries from recording-share into the vault.
 *
 * The platform keeps one public transcript per class session. This worker
 * pulls transcripts we have not imported yet, renders them as `Class Summary`
 * notes under `Class Summary/<Subject>/`, indexes them, and asks gbrain to
 * re-sync. Existing notes (same subject + date + title) are left untouched so
 * a local edit is never clobbered by a later platform read.
 *
 * Platform transcripts that already contain a class-summary (frontmatter
 * `Type: class-summary`) are stored as-is. Raw transcripts are summarized via
 * the meeting pipeline; if that fails we still keep the verbatim text.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import matter from 'gray-matter';
import { recordingShareConfig, rsFetch } from '@/lib/recordingShare';
import { cleanName } from '@/lib/yungu/courseware';
import { readSnapshot } from '@/lib/yungu/snapshots';
import { resolveVaultPath, writeNote } from '@/lib/vault';
import { indexFile } from '@/lib/indexer';
import { triggerGbrainSync } from '@/lib/gbrainSync';
import { normalizeCourseName } from './recordingShareMatch.js';
import { transcriptsEnabled } from './recordingShareTranscriptAccess.js';
import {
  parseNote,
  collectCourseHints,
  extractDateHint,
  stripDateFromTitle,
  resolveCourseFromIndex,
  enrichClassSummaryFrontmatter,
} from './recordingShareMetadata.js';

const DATA_DIR =
  process.env.YUNGU_DATA_DIR || path.join(os.homedir(), 'yungu-data');
const STATE_PATH = 'recording-share-import.json';
const ROOT = 'Class Summary';
const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_IMPORTS_PER_RUN = 5;
const INTERVAL_MS = 15 * 60 * 1000;

function readState() {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(DATA_DIR, STATE_PATH), 'utf8'),
    );
  } catch {
    return { version: 1, transcripts: {} };
  }
}

function writeState(state) {
  const target = path.join(DATA_DIR, STATE_PATH);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
    });
    fs.renameSync(tmp, target);
  } catch (error) {
    console.error('[recording-share-import] write state failed', error);
  }
}

export function bjDateKey(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + BJ_OFFSET_MS).toISOString().slice(0, 10);
}

export function bjHm(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + BJ_OFFSET_MS).toISOString().slice(11, 16);
}

/** A transcript made of a handful of characters repeated forever is noise. */
export function isLowQualityTranscript(text) {
  const value = String(text || '').trim();
  if (!value) return true;
  const sample = value.slice(0, 5000);
  if (sample.length >= 1000 && new Set(sample).size < 30) return true;
  return false;
}

/** Keep filenames readable while removing path separators and control chars. */
export function safeFilename(value, fallback = 'Class Summary') {
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 140)
    .trim();
  return cleaned || fallback;
}

/** Strip a trailing section marker so `S Academic English 1` finds `...-1-I`. */
function courseKey(value) {
  return normalizeCourseName(value);
}

function listSubjectFolders() {
  try {
    return fs
      .readdirSync(resolveVaultPath(ROOT), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

export function resolveSubjectFolder(subject, folders = listSubjectFolders()) {
  const cleaned = cleanName(subject) || '未分类';
  if (folders.includes(cleaned)) return cleaned;
  const wanted = courseKey(cleaned);
  const match = folders.find((folder) => courseKey(folder) === wanted);
  return match || cleaned;
}

function titleFromBody(body) {
  const line = String(body || '').match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (!line) return null;
  const date = extractDateHint({}, line);
  const topic = stripDateFromTitle(line) || line;
  return { date, topic, title: line };
}

/**
 * Read the platform note's own metadata. Course name comes from the platform
 * task/timetable when available; the note's frontmatter is only a fallback so
 * arbitrary third-party note formats cannot strand a summary under the wrong
 * course folder.
 */
export function describeTranscript(transcript, text, courseName = '') {
  const parsed = parseNote(text);
  const fm = parsed.data || {};
  const body = String(parsed.content || '').trim();
  const h1 = titleFromBody(body);

  const subject =
    String(courseName || '').trim() ||
    String(fm.Subject || '').trim() ||
    String(transcript?.course_name || transcript?.course_code || '').trim() ||
    '未分类';
  const date =
    extractDateHint(fm, body) ||
    h1?.date ||
    bjDateKey(transcript?.starts_at) ||
    '未定日期';
  const topic =
    h1?.topic ||
    String(subject || transcript?.course_name || transcript?.course_code || '').trim();
  const title = `${date} 12:00 - ${topic}`;

  return {
    fm,
    body,
    subject,
    courseName: String(courseName || '').trim(),
    date,
    topic,
    title,
    isClassSummary:
      String(fm.type ?? fm.Type ?? '').toLowerCase() === 'class-summary' ||
      /^##\s+(课程概要|课程总结|本课定位|知识地图|逐概念详解|Course Summary|Lecture Overview)/m.test(
        body,
      ),
  };
}

function normalizeTags(fm, subject) {
  const raw = fm?.tags ?? fm?.Tags;
  const tags = Array.isArray(raw)
    ? [...raw]
    : typeof raw === 'string'
      ? raw
          .split(/[,，、;；|]/)
          .map((tag) => tag.trim())
          .filter(Boolean)
      : [];
  for (const tag of [
    'type/class-summary',
    `subject/${subject}`,
    'recording-share',
  ]) {
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

async function summarizeRawTranscript(text, subject, date) {
  const { runPass3En, runPass4Assemble } = await import(
    '@/lib/meetingPipeline/passes'
  );
  const summary = await runPass3En(text, { subject });
  if (!summary || !summary.trim()) return null;
  return runPass4Assemble({
    metadata: { date, topic: subject },
    cleanedTranscript: text,
    summaryEn: summary,
    subject,
  });
}

function classSummaryFrontmatter(fm, info, bodyForEnrich = info.body) {
  const base = {
    ...fm,
    type: 'lesson',
    Subject: info.subject,
    Date: info.date,
    Source: 'recording-share',
    'Recording-Share-Transcript': info.transcriptId,
    'Recording-Share-Task': info.transcriptTaskId,
    'Recording-Share-Author': info.transcriptAuthor || '',
    FetchedAt: new Date().toISOString(),
    tags: normalizeTags(fm, info.subject),
  };
  return enrichClassSummaryFrontmatter(base, bodyForEnrich, {
    courseName: info.courseName,
    date: info.date,
  });
}

async function buildNote(transcript, text, info) {
  const context = {
    ...info,
    transcriptId: transcript.id,
    transcriptTaskId: transcript.task_id,
    transcriptAuthor: transcript.author_username || '',
  };

  if (info.isClassSummary) {
    return matter.stringify(
      info.body,
      classSummaryFrontmatter(info.fm, context, info.body),
    );
  }

  // Raw transcript: let the existing course pipeline produce the same
  // class-summary scaffold as audio uploads. Fall back to the verbatim text.
  if (text.length >= 200 && text.length <= 40000) {
    try {
      const generated = await summarizeRawTranscript(
        text,
        info.subject,
        info.date,
      );
      if (generated) {
        const parsed = parseNote(generated);
        return matter.stringify(
          parsed.content.trim(),
          classSummaryFrontmatter(parsed.data, context, parsed.content),
        );
      }
    } catch (error) {
      console.warn(
        '[recording-share-import] summary failed, storing raw transcript',
        transcript.id,
        error?.message || error,
      );
    }
  }

  const fallbackBody = `# ${info.title}

## 课程概要
> 平台原始纪要（自动抓取，未生成摘要）。

## Transcript
<!-- verbatim transcript from recording-share -->
${text.trim()}
`;
  return matter.stringify(
    fallbackBody,
    classSummaryFrontmatter({}, context, fallbackBody),
  );
}

function existingPath(info, folders) {
  const subjectFolder = resolveSubjectFolder(info.subject, folders);
  const folder = `${ROOT}/${subjectFolder}`;
  const file = safeFilename(`${info.date} - ${info.topic}`);
  const exact = `${folder}/${file}.md`;

  // A local class summary may have a different topic/title than the platform
  // copy, but one class session per subject per day is the norm. Treat any
  // same-date note in that subject folder as already imported so raw
  // transcripts submitted by our own upload pipeline never create duplicates.
  try {
    const names = fs.readdirSync(resolveVaultPath(folder));
    if (names.includes(`${file}.md`)) {
      return { path: exact, subject: subjectFolder };
    }
    const sameDay = names.find(
      (name) =>
        name.endsWith('.md') && name.startsWith(`${info.date} - `),
    );
    if (sameDay) {
      return { path: `${folder}/${sameDay}`, subject: subjectFolder };
    }
  } catch {
    // Folder does not exist yet.
  }

  return { path: exact, subject: subjectFolder };
}

function scheduleEntriesFromSnapshots() {
  const entries = [];
  const seen = new Set();
  for (const name of ['schedule.json', 'schedule-next.json']) {
    let snapshot;
    try {
      snapshot = readSnapshot(name);
    } catch {
      continue;
    }
    const days = Array.isArray(snapshot?.days) ? snapshot.days : [];
    for (const day of days) {
      if (!day?.date) continue;
      for (const entry of Array.isArray(day.entries) ? day.entries : []) {
        if (!entry?.isCourse || !entry?.name) continue;
        if (!entry.start || !entry.end || entry.end <= entry.start) continue;
        const key = `${day.date}|${entry.name}|${entry.start}|${entry.end}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({
          name: String(entry.name).trim(),
          date: day.date,
          start: entry.start,
          end: entry.end,
        });
      }
    }
  }
  return entries;
}

/**
 * Course evidence for the importer. `/tasks` is authoritative for the session;
 * the local timetable snapshot fills gaps when a transcript has no course_name
 * or task_id (e.g. uploaded by someone whose note format we don't control).
 */
async function buildCourseIndex() {
  let tasks = [];
  try {
    const list = await rsFetch('/tasks', { timeout: 15000 });
    tasks = Array.isArray(list) ? list : [];
  } catch (error) {
    console.warn(
      '[recording-share-import] /tasks unavailable, using timetable only',
      error?.message || error,
    );
  }
  return { tasks, schedule: scheduleEntriesFromSnapshots() };
}

/** Import one transcript. Returns a compact receipt for the state file. */
async function importTranscript(transcript, folders, courseIndex = null) {
  const listText = String(transcript?.text || '');
  const draft = parseNote(listText);
  const hints = collectCourseHints(draft.data, draft.content);
  const index = courseIndex || { tasks: [], schedule: [] };
  const resolved = resolveCourseFromIndex({
    transcript,
    tasks: index.tasks,
    schedule: index.schedule,
    hints,
  });
  const info = describeTranscript(transcript, listText, resolved.name);
  info.courseSource = resolved.source;
  info.courseHints = hints;
  const targetInfo = existingPath(info, folders);
  const target = targetInfo.path;
  // Use the folder's canonical spelling so this note groups with existing
  // class summaries even when the platform course name has no section suffix.
  info.subject = targetInfo.subject;

  // A note already written locally (by the upload pipeline or an earlier
  // import) wins; do not overwrite a human edit with the platform copy.
  if (fs.existsSync(resolveVaultPath(target))) {
    return {
      status: 'exists',
      path: target,
      subject: info.subject,
      date: info.date,
      courseSource: info.courseSource,
    };
  }

  if (isLowQualityTranscript(listText)) {
    return {
      status: 'skipped',
      reason: 'low_quality',
      path: target,
      subject: info.subject,
      date: info.date,
      courseSource: info.courseSource,
    };
  }

  let text = listText;
  try {
    const detail = await rsFetch(`/transcripts/${transcript.id}`);
    if (detail?.text) text = String(detail.text);
  } catch (error) {
    console.warn(
      '[recording-share-import] detail failed, using list text',
      transcript.id,
      error?.message || error,
    );
  }

  const detailInfo = describeTranscript(transcript, text, resolved.name);
  detailInfo.courseSource = info.courseSource;
  detailInfo.subject = targetInfo.subject;
  const note = await buildNote(transcript, text, detailInfo);
  await writeNote(target, note, { atomic: true });
  await indexFile(target).catch((error) => {
    console.warn(
      '[recording-share-import] indexed note failed',
      target,
      error?.message || error,
    );
  });
  triggerGbrainSync('recording-share-import');
  return {
    status: 'imported',
    path: target,
    subject: info.subject,
    date: info.date,
    courseSource: info.courseSource,
    chars: text.length,
  };
}

/**
 * Pull every public transcript not seen before. Safe to call repeatedly:
 * the state file records submitted_at/char_count, and an existing note is
 * never overwritten.
 */
export async function syncRecordingShareTranscripts({ force = false } = {}) {
  if (!transcriptsEnabled()) {
    return { status: 'disabled', reason: 'RECORDING_SHARE_TRANSCRIPTS 未开启' };
  }

  const cfg = recordingShareConfig();
  if (!cfg.configured) {
    return { status: 'skipped', reason: 'RECORDING_SHARE_TOKEN 未配置' };
  }

  let list;
  try {
    list = await rsFetch('/transcripts');
  } catch (error) {
    return {
      status: 'failed',
      error: error?.message || String(error),
    };
  }
  if (!Array.isArray(list)) list = [];

  const state = readState();
  state.version = 1;
  state.transcripts = state.transcripts || {};
  state.lastRunAt = new Date().toISOString();

  const folders = listSubjectFolders();
  let imported = 0;
  let existing = 0;
  let skipped = 0;
  let courseIndexPromise = null;
  const getCourseIndex = () => {
    if (!courseIndexPromise) courseIndexPromise = buildCourseIndex();
    return courseIndexPromise;
  };

  for (const transcript of list) {
    const id = String(transcript?.id ?? '');
    if (!id) continue;
    const prev = state.transcripts[id];
    const unchanged =
      prev &&
      prev.status !== 'failed' &&
      prev.submitted_at === transcript.submitted_at &&
      prev.char_count === transcript.char_count;
    if (!force && unchanged) continue;
    if (imported >= MAX_IMPORTS_PER_RUN) break;

    try {
      const result = await importTranscript(transcript, folders, await getCourseIndex());
      state.transcripts[id] = {
        ...result,
        submitted_at: transcript.submitted_at || null,
        char_count: transcript.char_count ?? null,
        course_name: transcript.course_name || null,
        resolved_course_name: result.subject || null,
        course_source: result.courseSource || null,
        author_username: transcript.author_username || null,
        checkedAt: new Date().toISOString(),
      };
      if (result.status === 'imported') imported += 1;
      else if (result.status === 'exists') existing += 1;
      else skipped += 1;
      console.log('[recording-share-import]', id, result.status, result.path);
    } catch (error) {
      console.error(
        '[recording-share-import] transcript failed',
        id,
        error?.message || error,
      );
      state.transcripts[id] = {
        ...(prev || {}),
        status: 'failed',
        error: error?.message || String(error),
        submitted_at: transcript.submitted_at || null,
        char_count: transcript.char_count ?? null,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  state.lastSuccessAt = new Date().toISOString();
  writeState(state);
  return {
    status: 'ok',
    total: list.length,
    imported,
    existing,
    skipped,
    statePath: path.join(DATA_DIR, STATE_PATH),
  };
}

export function importStatus() {
  const state = readState();
  return {
    enabled: transcriptsEnabled(),
    configured: recordingShareConfig().configured,
    state,
  };
}

let started = false;
let running = false;

/** Check every 15 minutes; the first check runs shortly after boot. */
export function startRecordingShareImportWorker() {
  if (!transcriptsEnabled()) {
    console.log('[recording-share-import] disabled');
    return;
  }
  if (started) return;
  started = true;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await syncRecordingShareTranscripts();
      if (result.status === 'ok' && (result.imported || result.skipped)) {
        console.log('[recording-share-import] sync', result);
      }
    } catch (error) {
      console.error('[recording-share-import] worker error', error);
    } finally {
      running = false;
    }
  };

  setTimeout(tick, 75 * 1000).unref?.();
  setInterval(tick, INTERVAL_MS).unref?.();
  console.log('[recording-share-import] worker started');
}