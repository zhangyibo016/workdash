/**
 * lib/mcp/tools/yungu-courseware.js — 云谷课件域工具。
 *
 * 三条线：
 *  1. `yungu_courseware_list` —— 列课程、列某门课的课件文件（学生可见的教学步骤
 *     附件）。只读，数据来自 lib/yungu/courseware.js 的三个接口。
 *  2. `yungu_courseware_download` —— 把课件拉进 vault（`yungu/<课程>/课件/`），
 *     走 lib/fetch/store.js 的同一条写入 → 索引 → gbrain 同步链，和定时抓取一致。
 *     它只写本地 vault，不改云谷系统上的任何东西（同 yungu_download_attachment）。
 *  3. `yungu_api_get` —— 通用只读调用器，覆盖随附接口目录里的长尾读接口。写接口
 *     （含 deleteTask / setClassDate 这类 GET 写）一律拒绝，见 lib/yungu/apiAccess.js。
 *
 * 全量接口地图见仓库 docs/yungu-api-map.md 与 Hermes 技能 yungu-classroom。
 */

import { defineTool } from './index.js';
import {
  COURSEWARE_SEGMENT,
  coursewareFolder,
  flattenCoursewareFiles,
  listCourses,
  listUnitLessons,
  listUnits,
} from '@/lib/yungu/courseware.js';
import { yunguRequest } from '@/lib/yungu/client.js';
import { checkReadOnlyGetPath } from '@/lib/yungu/apiAccess.js';

/**
 * 下载走 lib/fetch/store.js 的同一条链（写入 → 索引 → gbrain 同步）。这里用
 * 动态 import 而不是顶层 import：registry.js 会被 lib/mcp/registry.test.js 直接
 * 加载，而 store.js 会拉起 lib/indexer 的 Prisma 客户端 —— 测试环境没有数据库，
 * 顶层 import 会让整个 MCP 测试套件在收集阶段就挂掉。
 */

/** 课件文件的精简视图：够 agent 挑选要下哪个 fileId。 */
function fileView(file) {
  return {
    fileId: file.fileId,
    name: file.name,
    type: file.type || null,
    unitName: file.unitName || null,
    lessonName: file.lessonName || null,
    elementTitle: file.elementTitle || null,
  };
}

async function coursewareList(args = {}) {
  const courseFilter = String(args?.course ?? '').trim();
  const unitId = args?.unitId != null ? String(args.unitId).trim() : '';

  // 直接给单元：只列这一个单元的教学步骤文件。
  if (unitId) {
    const lessons = await listUnitLessons(unitId);
    const files = flattenCoursewareFiles(lessons, { id: unitId });
    return {
      unitId,
      lessonCount: lessons.length,
      fileCount: files.length,
      files: files.map(fileView),
      downloadHint:
        '把 fileId 传给 yungu_courseware_download 即可只下这一个文件入库。',
    };
  }

  const courses = await listCourses();
  const matched = courseFilter
    ? courses.filter(
        (course) =>
          String(course?.courseId || '') === courseFilter ||
          String(course?.courseName || '').includes(courseFilter),
      )
    : [];

  // 没给课程：先给课程清单，让调用方挑一门，避免一次性把每门课都走一遍网络。
  if (!matched.length) {
    return {
      matched: false,
      courseCount: courses.length,
      courses: courses.map((course) => ({
        courseId: course?.courseId ?? null,
        courseName: course?.courseName ?? '',
        grade: course?.suitGradeName ?? course?.grade ?? null,
      })),
      hint: courseFilter
        ? `没有匹配「${courseFilter}」的课程；上面是在读课程清单。`
        : '传 course（课程名片段或 courseId）再列课件。',
    };
  }

  const out = [];
  for (const course of matched.slice(0, 5)) {
    const units = await listUnits(course.courseId);
    const files = [];
    const seen = new Set();
    for (const unit of units) {
      let lessons = [];
      try {
        lessons = await listUnitLessons(unit.id);
      } catch {
        continue; // 单个单元读不到不该让整门课失败
      }
      for (const file of flattenCoursewareFiles(lessons, unit)) {
        if (seen.has(file.fileId)) continue;
        seen.add(file.fileId);
        files.push(file);
      }
    }
    out.push({
      courseId: course.courseId ?? null,
      courseName: course.courseName ?? '',
      folder: coursewareFolder(course.courseName),
      unitCount: units.length,
      fileCount: files.length,
      files: files.map(fileView),
    });
  }

  return {
    matched: true,
    courses: out,
    downloadHint: `不传 fileId 时整门课入 ${COURSEWARE_SEGMENT}/ 文件夹；传 fileIds 只下选中的。`,
  };
}

async function coursewareDownload(args = {}) {
  const payload = { source: 'yungu-courseware' };
  if (args?.course !== undefined && args?.course !== null) {
    payload.course = String(args.course);
  }
  if (args?.limit !== undefined && args?.limit !== null && args?.limit !== '') {
    payload.limit = Number(args.limit);
  }
  const fileIds = Array.isArray(args?.fileIds)
    ? args.fileIds.map((id) => String(id))
    : [];
  if (args?.fileId !== undefined && args?.fileId !== null && args.fileId !== '') {
    fileIds.unshift(String(args.fileId));
  }
  if (fileIds.length) payload.fileIds = [...new Set(fileIds)];

  try {
    // 复用抓取链路：写入 → 索引 →（按设置）提交 → 触发 gbrain 同步。
    const { captureToVault } = await import('@/lib/fetch/store.js');
    const receipt = await captureToVault(payload);
    return {
      count: receipt.count,
      notes: receipt.notes.map((note) => ({
        path: note.path,
        title: note.title,
        dir: note.dir,
      })),
      committed: Boolean(receipt.commit),
      hint: `课件文件在每门课的 ${COURSEWARE_SEGMENT}/ 子文件夹里，笔记正文有相对链接；已触发 gbrain 同步。`,
    };
  } catch (error) {
    // 「和上次一样」不是失败：把它当成一次空结果的正常回答。
    if (error?.noop) {
      return { count: 0, notes: [], noop: true, message: error.message };
    }
    throw error;
  }
}

async function apiGet(args = {}) {
  const check = checkReadOnlyGetPath(args?.path, { domain: args?.domain });
  if (!check.ok) {
    const error = new Error(`${check.message}（${check.reason}）`);
    error.reason = check.reason;
    throw error;
  }
  const query =
    args?.query && typeof args.query === 'object' && !Array.isArray(args.query)
      ? args.query
      : undefined;
  const result = await yunguRequest(check.path, {
    method: 'GET',
    query,
    // `null` 交给 client 回落到会话里的主站 baseUrl。
    baseUrl: check.baseUrl || undefined,
  });
  return {
    domain: check.domain,
    path: check.path,
    httpStatus: result?.httpStatus ?? null,
    ifLogin: result?.ifLogin ?? null,
    status: result?.status ?? null,
    code: result?.code ?? null,
    message: result?.message ?? null,
    content: result?.content ?? null,
  };
}

export const yunguCoursewareTools = [
  defineTool({
    name: 'yungu_courseware_list',
    description:
      '列云谷课件（学生可见的课程文件）。不给参数时返回在读课程清单；给 course（课程名片段或 courseId）返回该课按单元/课次分组的课件文件（fileId/文件名/类型）；' +
      '给 unitId 则只列该单元。文件正文要用 yungu_courseware_download 拉进 vault 后再读。只读。',
    inputSchema: {
      properties: {
        course: {
          type: 'string',
          description: '课程名片段或 courseId；留空只返回课程清单',
        },
        unitId: { type: 'string', description: '可选：只看某个单元' },
      },
    },
    handler: coursewareList,
  }),
  defineTool({
    name: 'yungu_courseware_download',
    description:
      '把云谷课件下载进 vault：每门课一页 yungu/<课程>/课件.md，文件存到同目录的 课件/ 子文件夹，并索引、触发 gbrain 同步。' +
      'course 指定课程（名片段或 id），fileId 或 fileIds 只下指定文件，都不给则按 course 或全部课程抓。' +
      '只写本地 vault，不改云谷系统；内容没变化时返回 noop。写侧（会落盘）。',
    inputSchema: {
      properties: {
        course: { type: 'string', description: '课程名片段或 courseId' },
        fileId: { type: 'string', description: '只下这一个文件' },
        fileIds: {
          type: 'array',
          items: { type: 'string' },
          description: '只下这几个 fileId',
        },
        limit: {
          type: 'number',
          description: '本次最多处理几门课（默认 6，上限 30）',
        },
      },
    },
    handler: coursewareDownload,
  }),
  defineTool({
    name: 'yungu_api_get',
    description:
      '通用只读调用器：GET 任意云谷读接口并返回原始信封（status/code/message/content）。' +
      '接口清单见 Hermes 技能 yungu-classroom（references/yungu-api-map.md）。' +
      '默认打主站（task），可用 domain 切到 evaluation（综合评价/素养）、profile（活动）、' +
      'ai（AI 助教）、smart-scheduling（选课）、newphoto（相册）、leave（请假）等共享同一会话的子域。' +
      '只允许云谷服务前缀，且拒绝写接口（含 deleteTask、updateUnit、setClassDate 这类用 GET 实现的写操作）。' +
      '不确定某接口是读还是写时，先查技能文档，不要拿它试。只读。',
    inputSchema: {
      properties: {
        path: {
          type: 'string',
          description: '接口路径，例如 /api/my/currentCourses',
        },
        domain: {
          type: 'string',
          enum: [
            'task',
            'evaluation',
            'profile',
            'ai',
            'smart-scheduling',
            'newphoto',
            'leave',
          ],
          description: '目标子域，默认 task（主站）',
        },
        query: {
          type: 'object',
          description: '查询参数对象，例如 { courseId: 1086 }',
        },
      },
      required: ['path'],
    },
    handler: apiGet,
  }),
];
