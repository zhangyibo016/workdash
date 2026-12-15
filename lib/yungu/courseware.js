/**
 * lib/yungu/courseware.js — 云谷课件（学生可见的课程文件）的发现层。
 *
 * 学生的课程页是「课程 → 单元 → 课次 → 教学步骤 → 文件」这棵树：
 *   GET /api/my/currentCourses
 *   GET /api/listUnitUnderCourseStudent?courseId=
 *   GET /api/student/unit/lessonTeachingSteps?unitId=
 * 真正的课件文件在 `teachingSteps.elementContent[].fileModelList[]`，每个带
 * fileId / fileName / type。原件下载走 `/api/new_download_file?id=`（见 client）。
 *
 * 这三个接口都不在随附的接口目录里（那目录只收了主包的字面量路径），是实测
 * 可用的：目录本身警告过「动态拼接的抓不到、独立子应用不在内」。
 *
 * 这里只做发现和纯字符串处理，落盘交给 lib/fetch/sources/yungu-courseware.js，
 * 以保持 lib/yungu → lib/fetch 的单向依赖。
 */

import { yunguGet } from './client.js';

/** 课件在 vault 里的顶层目录，和作业一样挂在 yungu/ 下。 */
export const COURSEWARE_ROOT = 'yungu';
/** 课件文件的子目录名（同时也是课程笔记的文件名主干）。 */
export const COURSEWARE_SEGMENT = '课件';

/**
 * 课程名 → 安全的文件夹片段。沿用作业源的做法：删掉会破坏 Markdown 链接或
 * 文件系统路径的字符，压成单个短横线，并限长。
 */
export function cleanName(value, maxLength = 40) {
  return String(value || '')
    .replace(/[\\/:*?"<>|()[\]#%{}]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
}

/** 课件文件所在目录：`yungu/<课程>/课件`。 */
export function coursewareFolder(courseName) {
  const subject = cleanName(courseName) || '未分类';
  return `${COURSEWARE_ROOT}/${subject}/${COURSEWARE_SEGMENT}`;
}

/** 课程笔记的路径：`yungu/<课程>/课件.md`。 */
export function coursewareNotePath(courseName) {
  const subject = cleanName(courseName) || '未分类';
  return `${COURSEWARE_ROOT}/${subject}/${COURSEWARE_SEGMENT}.md`;
}

/** 学生在读的课程列表。 */
export async function listCourses() {
  const content = await yunguGet('/api/my/currentCourses');
  const data = content?.data;
  return Array.isArray(data) ? data : [];
}

/** 某门课里学生可见的单元。 */
export async function listUnits(courseId) {
  const content = await yunguGet('/api/listUnitUnderCourseStudent', { courseId });
  return Array.isArray(content) ? content : [];
}

/** 某个单元下每个课次的教学步骤（含课件文件）。 */
export async function listUnitLessons(unitId) {
  const content = await yunguGet('/api/student/unit/lessonTeachingSteps', {
    unitId,
  });
  return Array.isArray(content) ? content : [];
}

/** `teachingSteps` 可能是单个对象，也可能是数组；统一成数组。 */
function stepListOf(lesson) {
  const steps = lesson?.teachingSteps;
  if (Array.isArray(steps)) return steps;
  return steps ? [steps] : [];
}

/**
 * 把一门课里若干课次的教学步骤拍平成一串课件文件，按 fileId 去重。
 *
 * 同一个 fileId 可能在多个课次/教学步骤里被引用（老师复用同一份资料），
 * 只保留第一次出现的位置，避免同一份文件在笔记里列好几遍、也避免重复下载。
 *
 * @param {Array<object>} lessons `/api/student/unit/lessonTeachingSteps` 的 content
 * @param {{id?: string|number, name?: string}} [unit] 归属单元，用于笔记分组
 */
export function flattenCoursewareFiles(lessons, unit = {}) {
  const files = [];
  const seen = new Set();

  for (const lesson of Array.isArray(lessons) ? lessons : []) {
    const lessonId = lesson?.lessonId ?? lesson?.id ?? null;
    const lessonName = String(lesson?.lessonName ?? lesson?.name ?? '');
    const steps = stepListOf(lesson);

    for (const step of steps) {
      for (const element of step?.elementContent || []) {
        const elementTitle = String(element?.title ?? '');
        for (const file of element?.fileModelList || []) {
          const fileId = String(file?.fileId ?? '').trim();
          if (!fileId || seen.has(fileId)) continue;
          seen.add(fileId);
          files.push({
            fileId,
            name: String(file?.fileName ?? file?.name ?? `未命名文件-${fileId}`),
            type: String(file?.type ?? '').toLowerCase(),
            unitId: unit?.id != null ? String(unit.id) : null,
            unitName: String(unit?.name ?? ''),
            lessonId: lessonId == null ? null : String(lessonId),
            lessonName,
            elementTitle,
            downloadUrl: file?.downloadUrl ? String(file.downloadUrl) : '',
            previewUrl: file?.url ? String(file.url) : '',
          });
        }
      }
    }
  }

  return files;
}

/**
 * 一门课的完整课件清单：单元 + 去重后的文件。
 *
 * 一个单元一次 `lessonTeachingSteps`，所以课程越多、单元越多，网络调用越多；
 * `maxUnits` 是护栏，防止某门课的单元列表异常膨胀时把一次抓取拖垮。
 */
export async function collectCourseware(course, { maxUnits = 40 } = {}) {
  const units = await listUnits(course.courseId);
  const files = [];
  const seen = new Set();

  for (const unit of units.slice(0, maxUnits)) {
    let lessons = [];
    try {
      lessons = await listUnitLessons(unit.id);
    } catch {
      // 某个单元读不到（权限/已删除）不该让整门课失败，跳过并继续。
      continue;
    }
    for (const file of flattenCoursewareFiles(lessons, unit)) {
      if (seen.has(file.fileId)) continue;
      seen.add(file.fileId);
      files.push(file);
    }
  }

  return { course, units, files };
}
