#!/usr/bin/env node
/**
 * Normalize WorkDash meeting/lesson frontmatter for GBrain's native
 * `frontmatter_links` extraction.
 *
 * This is intentionally idempotent. New notes are already normalized when they
 * are assembled; this script exists for legacy pages and for imports that
 * bypassed the assembler. It only adds or fills fields — it never deletes body
 * content, existing frontmatter, or user edits.
 *
 * Usage:
 *   node scripts/gbrain-taxonomy-backfill.mjs --dry-run
 *   node scripts/gbrain-taxonomy-backfill.mjs --apply
 *   node scripts/gbrain-taxonomy-backfill.mjs --check   # exit 1 on drift
 *
 * Options:
 *   --vault <path>   Vault root (default: VAULT_PATH, VAULT_HOST_PATH, or
 *                    ~/workdash/vault)
 *   --json           Machine-readable dry-run/apply report
 *   --no-backup      Skip the pre-apply copy under .workdash/backups
 */

import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import * as yaml from 'js-yaml';

import {
  CATEGORY,
  MEETING_KIND,
  classifyCourse,
  classifyMeetingNote,
} from '../lib/meetingPipeline/taxonomy.js';

const args = new Set(process.argv.slice(2));
const APPLY = args.has('--apply');
const CHECK = args.has('--check');
const JSON_OUT = args.has('--json');
const NO_BACKUP = args.has('--no-backup');
const vaultArgIndex = process.argv.indexOf('--vault');
const VAULT =
  (vaultArgIndex > -1 && process.argv[vaultArgIndex + 1]) ||
  firstExistingDir([
    process.env.VAULT_PATH,
    process.env.VAULT_HOST_PATH,
    path.join(process.env.HOME || '/tmp', 'workdash', 'vault'),
    '/vault',
  ]);

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;
const CLASSROOM_TITLE_RE = /(lesson|classroom|tutorial|课程|课堂)/i;

function firstExistingDir(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // try the next candidate
    }
  }
  throw new Error(
    'Vault not found. Pass --vault or set VAULT_PATH/VAULT_HOST_PATH.',
  );
}

function walkMarkdown(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(full, out);
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function asList(value) {
  if (Array.isArray(value)) return value;
  if (value == null || value === '') return [];
  return [value];
}

function isEmpty(value) {
  return (
    value == null ||
    value === '' ||
    (Array.isArray(value) && value.length === 0)
  );
}

function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function yamlLines(key, value) {
  return yaml
    .dump({ [key]: value }, { lineWidth: -1, noRefs: true })
    .trimEnd()
    .split('\n');
}

function findKeyBlock(lines, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = lines.findIndex((line) =>
    new RegExp(`^${escaped}:\\s*`).test(line),
  );
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() === '') break;
    if (!/^\s/.test(line)) break;
    end += 1;
  }
  return { start, end };
}

/**
 * Patch only the requested top-level keys. The body and all unrelated
 * frontmatter lines stay byte-for-byte unchanged.
 */
function patchFrontmatter(raw, updates, parsedData) {
  const match = raw.match(FM_RE);
  if (!match) throw new Error('missing YAML frontmatter');

  const originalLines = match[1].split(/\r?\n/);
  const lines = [...originalLines];
  const changed = [];

  for (const [key, value] of Object.entries(updates)) {
    if (sameValue(parsedData[key], value)) continue;
    const block = yamlLines(key, value);
    const found = findKeyBlock(lines, key);
    if (found) {
      lines.splice(found.start, found.end - found.start, ...block);
    } else {
      while (lines.length && lines[lines.length - 1].trim() === '') {
        lines.pop();
      }
      lines.push(...block);
    }
    changed.push(key);
  }

  if (changed.length === 0) return { raw, changed: [] };

  const body = raw.slice(match[0].length);
  return {
    raw: `---\n${lines.join('\n')}\n---\n${body}`,
    changed,
  };
}

function buildPeopleIndex(vault) {
  const byName = new Map();
  const titlesBySlug = new Map();
  const dir = path.join(vault, 'people');
  for (const file of walkMarkdown(dir)) {
    let data;
    try {
      data = matter(fs.readFileSync(file, 'utf8')).data;
    } catch {
      continue;
    }
    const stem = path.basename(file, '.md');
    const slug = `people/${stem}`;
    const title = String(data.title ?? '').trim();
    if (title) {
      titlesBySlug.set(stem, title);
      titlesBySlug.set(slug, title);
    }
    const values = [
      stem,
      slug,
      data.title,
      data.english_name,
      ...asList(data.aliases),
    ];
    for (const value of values) {
      const text = String(value ?? '').trim();
      if (text) byName.set(text, slug);
    }
  }
  return { byName, titlesBySlug };
}

function resolveAttendee(value, people) {
  let name = String(value ?? '').trim();
  if (!name) return null;
  let display = name;
  const link = name.match(/^\[\[([^\]]+)\]\]$/);
  if (link) {
    const [target, alias] = link[1].split('|');
    name = target.trim();
    display = alias?.trim() || name;
    if (display === name) {
      display = people.titlesBySlug.get(name) || name;
    }
  }
  if (name.startsWith('people/')) return { name, slug: name, display };
  const slug = people.byName.get(name);
  return slug ? { name, slug, display } : { name, slug: null, display };
}

function normalizeAttendeesBody(raw, people) {
  const lines = raw.split('\n');
  const start = lines.findIndex((line) => /^##\s+Attendees\s*$/.test(line));
  if (start === -1) return { raw, changed: false };

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }

  let changed = false;
  for (let i = start + 1; i < end; i += 1) {
    const match = lines[i].match(/^(\s*[-*]\s+)(.+?)\s*$/);
    if (!match) continue;
    const value = match[2].trim();
    if (!/^\[\[.+\]\]$/.test(value)) continue;
    const resolved = resolveAttendee(value, people);
    const next = `${match[1]}${resolved?.display || value}`;
    if (next !== lines[i]) {
      lines[i] = next;
      changed = true;
    }
  }

  return { raw: lines.join('\n'), changed };
}

function lessonPlan(file, parsedData, raw) {
  const data = parsedData;
  const dateFromName = path.basename(file).match(DATE_RE)?.[1];
  const subjectRaw = String(data.Subject ?? '').trim();
  const classification = classifyCourse(subjectRaw || path.basename(path.dirname(file)));

  const updates = {};
  if (isEmpty(data.category)) updates.category = classification.category;
  if (!isEmpty(classification.subject) && isEmpty(data.subject)) {
    updates.subject = classification.subject;
  }
  if (!isEmpty(classification.course) && isEmpty(data.course)) {
    updates.course = classification.course;
  }
  if (
    classification.courseAliases.length > 0 &&
    isEmpty(data.course_aliases)
  ) {
    updates.course_aliases = classification.courseAliases;
  }
  if (
    !isEmpty(classification.subjectSlug) &&
    isEmpty(data.subjects)
  ) {
    updates.subjects = [classification.subjectSlug];
  }
  if (isEmpty(data.taxonomy_version)) {
    updates.taxonomy_version = classification.taxonomyVersion;
  }
  if (classification.needsReview && data.needs_review !== true) {
    updates.needs_review = true;
  }
  if (isEmpty(data.Date) && dateFromName) updates.Date = dateFromName;

  const patched = patchFrontmatter(raw, updates, data);
  const finalSubjects = updates.subjects ?? data.subjects ?? [];
  return {
    kind: 'lesson',
    file,
    category: updates.category ?? data.category,
    subject: updates.subject ?? data.subject ?? '',
    course: updates.course ?? data.course ?? '',
    changes: patched.changed,
    nextRaw: patched.raw,
    expectedEdges: asList(finalSubjects).map((slug) => ({
      type: 'relates_to',
      target: slug,
    })),
    needsReview: updates.needs_review ?? data.needs_review ?? false,
  };
}

function meetingPlan(file, parsedData, raw, people) {
  const data = parsedData;
  const title =
    String(data.title ?? '').trim() ||
    String(raw.match(/^#\s+(.+)$/m)?.[1] ?? '').trim() ||
    path.basename(file, '.md');
  const topic = `${title} ${path.basename(file, '.md')}`;
  const subjectRaw = String(data.Subject ?? '').trim();
  const courseClass = subjectRaw ? classifyCourse(subjectRaw) : null;
  const meeting = classifyMeetingNote({
    courseMode: false,
    course: '',
    meetingType: data.Subtype,
    topic,
    project: data.Project,
    actionItems: asList(data['Action Items']),
    decisions: asList(data.Decisions),
  });

  let category = meeting.category;
  let needsReview = meeting.needsReview;
  if (courseClass) {
    if (courseClass.category !== CATEGORY.OTHER) {
      category = courseClass.category;
      needsReview = courseClass.needsReview;
    } else if (meeting.category === CATEGORY.OTHER) {
      category = CATEGORY.OTHER;
      needsReview = meeting.needsReview || courseClass.needsReview;
    }
  }

  const titleClass = classifyCourse(topic);
  let meetingKind =
    courseClass?.category === CATEGORY.SUBJECT ||
    titleClass.category === CATEGORY.SUBJECT ||
    CLASSROOM_TITLE_RE.test(topic)
      ? MEETING_KIND.CLASSROOM
      : meeting.meetingKind;
  if (
    category === CATEGORY.SUBJECT &&
    meetingKind !== MEETING_KIND.LECTURE
  ) {
    meetingKind = MEETING_KIND.CLASSROOM;
  }

  const attendees = Array.isArray(data.attendees)
    ? data.attendees
    : Array.isArray(data.Attendees)
      ? data.Attendees
      : [];

  const updates = {};
  if (isEmpty(data.category)) updates.category = category;
  if (isEmpty(data.meeting_kind)) updates.meeting_kind = meetingKind;
  if (!Object.hasOwn(data, 'attendees')) updates.attendees = attendees;
  if (isEmpty(data.taxonomy_version)) updates.taxonomy_version = 1;
  if (needsReview && data.needs_review !== true) updates.needs_review = true;

  const patched = patchFrontmatter(raw, updates, data);
  const body = normalizeAttendeesBody(patched.raw, people);
  const finalAttendees = updates.attendees ?? data.attendees ?? [];
  const resolved = asList(finalAttendees).map((value) =>
    resolveAttendee(value, people),
  );
  const unresolved = resolved.filter((item) => item && !item.slug);
  return {
    kind: 'meeting',
    file,
    category: updates.category ?? data.category,
    meetingKind: updates.meeting_kind ?? data.meeting_kind,
    changes: body.changed
      ? [...patched.changed, 'body_attendees']
      : patched.changed,
    nextRaw: body.raw,
    expectedEdges: resolved
      .filter((item) => item?.slug)
      .map((item) => ({ type: 'attended', target: item.slug })),
    unresolved,
    needsReview: updates.needs_review ?? data.needs_review ?? false,
  };
}

function collectPlans(vault, people) {
  const plans = [];

  for (const file of walkMarkdown(path.join(vault, 'meetings'))) {
    const rel = path.relative(vault, file);
    if (rel.startsWith('meetings/dingtalk/') || path.dirname(rel) === 'meetings') {
      const raw = fs.readFileSync(file, 'utf8');
      const data = matter(raw).data;
      if (data.type === 'meeting') plans.push(meetingPlan(file, data, raw, people));
    }
  }

  for (const file of walkMarkdown(path.join(vault, 'Class Summary'))) {
    const raw = fs.readFileSync(file, 'utf8');
    const data = matter(raw).data;
    if (data.type === 'lesson') plans.push(lessonPlan(file, data, raw));
  }

  return plans;
}

function backupFiles(vault, plans) {
  if (NO_BACKUP) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(vault, '.workdash', 'backups', `taxonomy-${stamp}`);
  for (const plan of plans) {
    const rel = path.relative(vault, plan.file);
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(plan.file, target);
  }
  return dir;
}

function printPlan(plan, vault) {
  const rel = path.relative(vault, plan.file);
  const edgeSummary = plan.expectedEdges
    .map((edge) => `${edge.type}->${edge.target}`)
    .join(', ');
  const unresolved = plan.unresolved?.length
    ? ` unresolved=${plan.unresolved.map((item) => item.name).join(' | ')}`
    : '';
  console.log(
    `${plan.kind === 'lesson' ? 'L' : 'M'} ${rel}\n` +
      `  changes: ${plan.changes.join(', ') || '(none)'}\n` +
      `  category: ${plan.category || '(empty)'}${plan.meetingKind ? ` · ${plan.meetingKind}` : ''}` +
      `${plan.needsReview ? ' · needs_review' : ''}\n` +
      `  expected edges: ${edgeSummary || '(none)'}${unresolved}`,
  );
}

function main() {
  const people = buildPeopleIndex(VAULT);
  const plans = collectPlans(VAULT, people);
  const changed = plans.filter((plan) => plan.changes.length > 0);

  if (JSON_OUT) {
    const report = {
      vault: VAULT,
      apply: APPLY,
      total: plans.length,
      changed: changed.length,
      lessons: plans.filter((plan) => plan.kind === 'lesson').length,
      meetings: plans.filter((plan) => plan.kind === 'meeting').length,
      files: plans.map((plan) => ({
        file: path.relative(VAULT, plan.file),
        kind: plan.kind,
        changes: plan.changes,
        category: plan.category,
        meetingKind: plan.meetingKind ?? null,
        needsReview: plan.needsReview,
        expectedEdges: plan.expectedEdges,
        unresolved: plan.unresolved?.map((item) => item.name) ?? [],
      })),
    };
    if (CHECK) {
      console.log(JSON.stringify(report, null, 2));
      if (changed.length > 0) process.exitCode = 1;
      return;
    }
    if (APPLY && changed.length > 0) {
      const backupDir = backupFiles(VAULT, changed);
      for (const plan of changed) fs.writeFileSync(plan.file, plan.nextRaw);
      report.written = changed.length;
      report.backup = backupDir;
    }
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  for (const plan of plans) {
    if (plan.changes.length > 0) printPlan(plan, VAULT);
  }
  console.log(
    `\n${plans.length} page(s) scanned · ${changed.length} need changes` +
      ` · ${plans.filter((plan) => plan.kind === 'lesson').length} lessons` +
      ` · ${plans.filter((plan) => plan.kind === 'meeting').length} meetings`,
  );

  if (CHECK) {
    if (changed.length > 0) process.exitCode = 1;
    return;
  }

  if (!APPLY) {
    console.log('dry-run only; pass --apply to write');
    return;
  }

  if (changed.length === 0) {
    console.log('nothing to write');
    return;
  }

  const backupDir = backupFiles(VAULT, changed);
  for (const plan of changed) fs.writeFileSync(plan.file, plan.nextRaw);
  if (backupDir) console.log(`backup: ${backupDir}`);
  console.log(`wrote ${changed.length} page(s)`);
}

main();