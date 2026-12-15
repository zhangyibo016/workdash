/**
 * lib/fetch/sources/yungu-courseware.js — capture 云谷课件 (the files students see
 * on a lesson's teaching steps) into the vault.
 *
 * Shape: one page per course, `yungu/<课程>/课件.md`, and every课件 file in a
 * sibling folder `yungu/<课程>/课件/<fileId>-<文件名>`. The note links the files
 * relatively, so the Files panel and Obsidian both open them and the brain keeps
 * the human-readable name as text.
 *
 * The tree is 课程 → 单元 → 课次 → 教学步骤 → `fileModelList`, read live from the
 * student session (`~/.yungu/session.json`) — see lib/yungu/courseware.js for the
 * three endpoints and why they are not in the attached API catalogue.
 *
 * A course whose note already exists and whose file set did not change is skipped
 * whole on an automatic run, which is what makes it safe to leave 定时抓取 on: a
 * settled course costs one directory listing and one read, no downloads.
 */

import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import { resolveVaultPath } from '@/lib/vault';
import { resolveOriginalFileUrl } from '@/lib/yungu/client.js';
import {
  COURSEWARE_ROOT,
  COURSEWARE_SEGMENT,
  cleanName,
  collectCourseware,
  coursewareFolder,
  coursewareNotePath,
  listCourses,
} from '@/lib/yungu/courseware.js';
import { CaptureError } from '../errors.js';
import { captureLimits } from '../settings.js';
import { downloadFile, isStorableFileType } from './media.js';

// How many courses one click (or one automatic cycle) may walk. Each course is
// one units call plus one lesson-steps call per unit, so this is the knob that
// bounds a run against a slow platform. The default covers a full timetable
// (a student carries ~14 courses, and empty ones cost a single API call each)
// so that leaving the source on with no saved params still captures everything.
const MAX_COURSES_DEFAULT = 20;
const MAX_COURSES_CEILING = 30;
// Bigger than the console's 网页抓取上限 (2 MB default), because a lecture
// handout is routinely 5-10 MB and silently dropping every document would make
// the page useless. Mirrors lib/fetch/sources/yungu.js.
const MAX_FILE_BYTES = 20 * 1024 * 1024;

export const meta = {
  id: 'yungu-courseware',
  label: '云谷课件',
  hint: '每门课一页 yungu/<课程>/课件.md，学生可见的课件文件存进同目录的 课件/ 子文件夹',
  dir: COURSEWARE_ROOT,
  slow: true,
  auto: true,
  fields: [
    {
      name: 'course',
      label: '课程过滤',
      type: 'text',
      placeholder: '选填，课程名包含该词才抓，例如「语文」',
    },
    {
      name: 'limit',
      label: '本次最多几门课',
      type: 'number',
      placeholder: String(MAX_COURSES_DEFAULT),
    },
  ],
};

function downloadsAllowed() {
  return process.env.CAPTURE_ALLOW_DOWNLOADS !== '0';
}

/**
 * Extension we can judge before downloading: the file name first, then the
 * platform's `type` field. `link` / `file` are the platform's way of saying
 * "unknown", so they must not be turned into a bogus extension.
 */
function knownExtension(item) {
  const fromName = path.extname(String(item?.name || '')).toLowerCase();
  if (fromName && fromName.length <= 6) return fromName;
  const type = String(item?.type || '').toLowerCase();
  if (!type || type === 'link' || type === 'file') return '';
  return type.startsWith('.') ? type : `.${type}`;
}

async function folderNames(folder) {
  try {
    return new Set(await readdir(resolveVaultPath(folder)));
  } catch {
    return new Set(); // the folder does not exist yet
  }
}

async function fileExists(relativePath) {
  try {
    const info = await stat(resolveVaultPath(relativePath));
    return info.isFile();
  } catch {
    return false;
  }
}

/** The stored file already in the folder, matched by its leading `fileId-`. */
function storedFor(names, fileId) {
  const stem = `${fileId}-`;
  for (const name of names) {
    if (name.startsWith(stem)) return name;
  }
  return '';
}

/** The note body: sections by 课次, each file either linked or explained. */
function bodyOf({ course, items, capturedAt }) {
  const groups = new Map();
  for (const item of items) {
    const key = `${item.unitName || ''}\u0000${item.lessonName || '未命名课次'}`;
    if (!groups.has(key)) {
      groups.set(key, {
        unitName: item.unitName || '',
        lessonName: item.lessonName || '未命名课次',
        items: [],
      });
    }
    groups.get(key).items.push(item);
  }

  const stored = items.filter((item) => item.relPath).length;
  const failed = items.filter((item) => item.note?.startsWith('下载失败'));

  const head = [
    `- 课程：${course.courseName || '未知'}（ID \`${course.courseId}\`）`,
    `- 课件文件：${items.length} 个，已存入 vault ${stored} 个${
      failed.length ? `，${failed.length} 个下载失败` : ''
    }`,
    `- 抓取于：${capturedAt.toISOString()}`,
  ].join('\n');

  const sections = [];
  for (const group of groups.values()) {
    sections.push('', `## ${group.lessonName}`, '');
    if (group.unitName && group.unitName !== group.lessonName) {
      sections.push(`*单元：${group.unitName}*`, '');
    }
    for (const item of group.items) {
      const badge = item.ext || item.type || '';
      const kind = badge ? `｜${badge}` : '';
      if (item.relPath) {
        sections.push(`- [${item.name}](${item.relPath})${kind}`);
      } else {
        sections.push(
          `- ${item.name}（${item.note || '未存入 vault'}${kind}）`,
        );
      }
    }
  }

  return [
    `# 云谷课件 · ${course.courseName || '未分类'}`,
    '',
    head,
    ...sections,
    '',
    '> 课件来自课程的「教学步骤」，只含学生可见的文件。要按需下载单个文件，' +
      '用 MCP 工具 `yungu_courseware_download`。',
  ].join('\n');
}

/** One note result, in the shape lib/fetch/store.js expects. */
function renderNote({ course, items, units, capturedAt }) {
  const subject = cleanName(course?.courseName) || '未分类';
  const stored = items.filter((item) => item.relPath).length;
  const failed = items.filter((item) => item.note?.startsWith('下载失败')).length;

  return {
    title: `云谷课件 · ${course.courseName || subject}`,
    dir: COURSEWARE_ROOT,
    source: meta.id,
    // The subject folder is the note's own directory, so lib/fetch/paths.js
    // honours the declared relativePath and rewrites this exact file next time.
    relativePath: coursewareNotePath(course.courseName),
    frontmatter: {
      type: 'source',
      title: `云谷课件 · ${course.courseName || subject}`,
      Source: 'yungu',
      Subject: course.courseName || '未分类',
      'Course-Id': course.courseId ?? null,
      'Unit-Count': Array.isArray(units) ? units.length : null,
      Files: items.length,
      Stored: stored,
      Failed: failed || null,
      FetchedAt: capturedAt.toISOString(),
      tags: ['yungu', COURSEWARE_SEGMENT, subject],
    },
    body: bodyOf({ course, items, capturedAt }),
  };
}

/**
 * The shared worker: discover, download, and render notes for the courses that
 * match. Returns both the rendered notes (for lib/fetch/store.js) and the
 * per-course file detail (for the MCP tool's answer).
 *
 * @param {{course?: string, limit?: number|string, fileIds?: Array<string|number>,
 *   auto?: boolean}} [params]
 * @returns {Promise<{notes: object[], courses: Array<object>}>}
 * @throws {CaptureError} with `noop:true` when an automatic run has nothing new
 */
export async function pullCourseware({ course, limit, fileIds, auto } = {}) {
  const wanted =
    Array.isArray(fileIds) && fileIds.length
      ? new Set(fileIds.map((id) => String(id).trim()).filter(Boolean))
      : null;

  let all;
  try {
    all = await listCourses();
  } catch (error) {
    throw new CaptureError(
      `读云谷课程列表失败：${error?.message || error}。先确认 ~/.yungu/session.json 的会话还有效`,
      { status: 502, cause: error },
    );
  }
  if (!all.length) {
    throw new CaptureError('云谷课程列表是空的（会话可能已失效）', {
      status: 502,
    });
  }

  const filter = String(course || '').trim();
  const matched = filter
    ? all.filter(
        (entry) =>
          String(entry?.courseName || '').includes(filter) ||
          String(entry?.courseId || '') === filter,
      )
    : all;
  if (!matched.length) {
    throw new CaptureError(`没有匹配「${filter}」的课程`, { status: 404 });
  }

  const limitNumber = Number(limit);
  const maxCourses =
    Number.isFinite(limitNumber) && limitNumber > 0
      ? Math.min(Math.round(limitNumber), MAX_COURSES_CEILING)
      : MAX_COURSES_DEFAULT;

  const limits = await captureLimits();
  const allow = downloadsAllowed();
  const capturedAt = new Date();
  const notes = [];
  const courses = [];

  for (const entry of matched.slice(0, maxCourses)) {
    const folder = coursewareFolder(entry.courseName);
    const notePath = coursewareNotePath(entry.courseName);
    const names = await folderNames(folder);
    const { units, files } = await collectCourseware(entry);

    const items = [];
    for (const file of files) {
      if (wanted && !wanted.has(file.fileId)) continue;
      const item = { ...file };
      // The display badge the note shows: the actual extension when the name has
      // one, because the platform labels some `.pages` files `type: pdf`.
      const extension = knownExtension(file);
      item.ext = extension.replace(/^\./, '') || '';

      if (String(file.type).toLowerCase() === 'link') {
        item.note = '外链，不下载';
        items.push(item);
        continue;
      }

      const hit = storedFor(names, file.fileId);
      if (hit) {
        item.relPath = `${COURSEWARE_SEGMENT}/${hit}`;
        item.reused = true;
        items.push(item);
        continue;
      }

      if (extension && !isStorableFileType(extension)) {
        item.note = `${extension} 不存进 vault，只留链接`;
        items.push(item);
        continue;
      }
      if (!allow) {
        item.note = '本次未下载（CAPTURE_ALLOW_DOWNLOADS=0）';
        items.push(item);
        continue;
      }

      try {
        const url = await resolveOriginalFileUrl(file.fileId);
        const stored = await downloadFile({
          // Straight into 课件/ rather than <dir>/media/, so a course's
          // courseware is not mixed with assignment attachments.
          into: folder,
          fileId: file.fileId,
          name: file.name,
          url,
          maxBytes: Math.max(limits.fetchMaxBytes, MAX_FILE_BYTES),
          timeoutMs: limits.fetchTimeoutMs,
        });
        const base = path.basename(stored.relPath);
        item.relPath = `${COURSEWARE_SEGMENT}/${base}`;
        item.fresh = true;
        names.add(base);
      } catch (error) {
        item.note = `下载失败：${error?.message || error}`;
      }
      items.push(item);
    }

    const fresh = items.some((item) => item.fresh === true);
    // A failed download is worth retrying next cycle, EXCEPT one that was over
    // the byte cap: the cap is a fixed 20 MB the console cannot raise, so
    // retrying it would re-stream 20 MB every cycle and never succeed.
    const retryable = items.some(
      (item) =>
        item.note?.startsWith('下载失败') && !item.note.includes('上限'),
    );
    const changed = fresh || retryable || !(await fileExists(notePath));

    courses.push({
      courseId: entry.courseId,
      courseName: entry.courseName,
      dir: path.posix.dirname(folder),
      folder,
      notePath,
      unitCount: units.length,
      files: items.map((item) => ({
        fileId: item.fileId,
        name: item.name,
        type: item.type,
        ext: item.ext || null,
        unitName: item.unitName,
        lessonName: item.lessonName,
        path: item.relPath || null,
        reused: item.reused === true,
        note: item.note || null,
      })),
    });

    if (!auto || changed) {
      notes.push(renderNote({ course: entry, items, units, capturedAt }));
    }
  }

  if (!notes.length) {
    throw new CaptureError('云谷课件和上次一样，没有新内容', {
      status: 404,
      noop: true,
    });
  }

  return { notes, courses };
}

/**
 * The capture source entry point: lib/fetch/store.js writes each returned note.
 * @returns {Promise<object[]>}
 */
export async function capture(params = {}) {
  const { notes } = await pullCourseware(params);
  return notes;
}
