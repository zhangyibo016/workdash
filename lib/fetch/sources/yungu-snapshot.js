/**
 * lib/fetch/sources/yungu-snapshot.js — 云谷「快照」来源。
 *
 * 只读地把几块学生数据的当前状态抓成一页页笔记，落进 `yungu/<板块>/快照.md`：
 *
 *   growth      成长记录：指标树 / 记录类型 / 常规标签 / 学年与学期
 *   evaluation  综合评价：学业进展（课程成绩）/ 行为与勋章 / 素养卡片（评价子域）
 *   future      未来规划：选校单 / 学籍 / 标化 / 档案
 *   task        任务增强：作业清单 / 计数 / 每日量 / 提交率
 *
 * 设计取舍：
 *  - 一个板块一页，整页重写（不是每次追加），所以 `auto` 跑动时靠正文里的
 *    `Content-Hash` 判重 —— 内容没变就不落盘，避免每 30 分钟刷一次同样的快照。
 *  - 每个接口单独 try。某个接口挂了（无权限/改参数）只记一行错误，不拖垮整页。
 *  - 只发 GET（长尾读接口）；`/api/achievement/result_wall` 那类需要完整 POST
 *    DTO 的写风格读接口暂未纳入，见 docs/yungu-page-map.md 的已知缺口。
 *  - 子域（evaluation 等）走 `lib/yungu/domains.js` 的白名单 + 同一个 SESSION。
 *
 * 只会写本地 vault，不改云谷系统上的任何东西。
 */

import { readFile } from 'node:fs/promises';
import { hashContent, resolveVaultPath } from '@/lib/vault';
import { readSession, yunguRequest } from '@/lib/yungu/client.js';
import { CaptureError } from '../errors.js';

export const meta = {
  id: 'yungu-snapshot',
  label: '云谷快照',
  hint: '成长记录 / 综合评价 / 未来规划 / 任务统计的只读快照，每板块一页 yungu/<板块>/快照.md',
  dir: 'yungu',
  slow: true,
  auto: true,
  fields: [
    {
      name: 'group',
      label: '板块',
      type: 'text',
      placeholder: '留空=全部；growth / evaluation / future / task',
    },
  ],
};

/** 板块定义：key → 中文名（也是目录名）。 */
export const SNAPSHOT_GROUPS = {
  growth: '成长记录',
  evaluation: '综合评价',
  future: '未来规划',
  task: '任务',
};

// ---------------------------------------------------------------------------
// 取值/渲染：纯函数，方便单测
// ---------------------------------------------------------------------------

function inline(value) {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return `[${value.length} 项]`;
  if (typeof value === 'object') return `{${Object.keys(value).length} 字段}`;
  return String(value).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/**
 * 把任意 JSON 渲染成可读的 Markdown：对象数组出表格，其余出列表。
 * 纯函数，无网络。
 */
export function renderContent(content, { maxRows = 50, maxCols = 8 } = {}) {
  if (content === null || content === undefined) return '_（空）_';

  if (Array.isArray(content)) {
    if (!content.length) return '_（空）_';
    const allObjects = content.every(
      (item) => item && typeof item === 'object' && !Array.isArray(item),
    );
    if (allObjects) {
      const cols = [...new Set(content.flatMap((item) => Object.keys(item)))].slice(
        0,
        maxCols,
      );
      const rows = content.slice(0, maxRows);
      const head = `| ${cols.join(' | ')} |`;
      const sep = `| ${cols.map(() => '---').join(' | ')} |`;
      const body = rows.map(
        (item) => `| ${cols.map((col) => inline(item[col])).join(' | ')} |`,
      );
      const tail =
        content.length > rows.length
          ? `\n\n_（共 ${content.length} 条，这里列前 ${rows.length} 条）_`
          : '';
      return [head, sep, ...body].join('\n') + tail;
    }
    return content
      .slice(0, maxRows)
      .map((item) => `- ${inline(item)}`)
      .join('\n');
  }

  if (typeof content === 'object') {
    return Object.entries(content)
      .map(([key, value]) => {
        if (Array.isArray(value)) return `- **${key}**：${value.length} 项`;
        if (value && typeof value === 'object')
          return `- **${key}**：${Object.keys(value).length} 字段`;
        return `- **${key}**：${inline(value)}`;
      })
      .join('\n');
  }

  return `_${inline(content)}_`;
}

/** 一节：标题 + 原始接口 + 可读正文 + 折叠的原始 JSON。 */
export function renderSection(section) {
  const { label, domain, path, query, ok, code, message, content } = section;
  const where = domain && domain !== 'task' ? `${domain}.yungu.org` : 'task.yungu.org';
  const queryText =
    query && Object.keys(query).length
      ? `?${new URLSearchParams(
          Object.entries(query).map(([k, v]) => [k, String(v)]),
        ).toString()}`
      : '';
  const head = `## ${label}\n\n\`GET https://${where}${path}${queryText}\``;

  if (!ok) {
    return `${head}\n\n> ⚠️ 读取失败：${message || code || '未知错误'}`;
  }

  const raw = JSON.stringify(content ?? null, null, 2);
  const capped = raw.length > 8000 ? `${raw.slice(0, 8000)}\n…（已截断）` : raw;
  return `${head}\n\n${renderContent(content)}\n\n<details><summary>原始 JSON</summary>\n\n~~~json\n${capped}\n~~~\n\n</details>`;
}

/** 板块正文：页头 + 每节。纯函数（快照时间由调用方注入）。 */
export function renderGroupBody({ groupLabel, capturedAt, sections }) {
  const okCount = sections.filter((section) => section.ok).length;
  const failCount = sections.length - okCount;
  return [
    `# 云谷快照 · ${groupLabel}`,
    '',
    `- 板块：${groupLabel}`,
    `- 接口：${sections.length} 个，成功 ${okCount} 个${
      failCount ? `，失败 ${failCount} 个` : ''
    }`,
    `- 抓取于：${capturedAt}`,
    '',
    ...sections.map(renderSection),
    '',
    '> 只读快照，来自云谷学生端的读接口；要按需查单个接口，用 MCP 工具 `yungu_api_get`。',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 上下文：学生 id / 学段 / 学期 / 时间窗
// ---------------------------------------------------------------------------

function pad(n) {
  return String(n).padStart(2, '0');
}

function dayString(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 学期接口的 startTime/endTime 是 epoch 秒（不是字符串），直接 slice 会得到
 * 一串数字、被服务端当成非法日期。统一转成 YYYY-MM-DD。
 */
export function toDay(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value);
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    const date = new Date(n > 1e12 ? n : n * 1000);
    return Number.isNaN(date.getTime()) ? null : dayString(date);
  }
  return text.slice(0, 10);
}

/**
 * 解析本次抓取用的参数：优先从会话和学期接口推，失败时用保守兜底，保证即使
 * 学期接口挂了也能抓到「不带时间窗」的那些接口。
 */
export async function resolveContext(now = new Date()) {
  const session = readSession();
  const uid = session.userId ?? null;
  const stage = session.stage ?? 4;

  let semesterId = null;
  let semesterStart = null;
  let semesterEnd = null;
  try {
    const years = await yunguRequest('/api/listYearAndSemester');
    const list = Array.isArray(years.content) ? years.content : [];
    const current =
      list.find((item) => item?.ifCurrentSemester) ||
      list.find((item) => item?.semId) ||
      null;
    if (current) {
      semesterId = current.semId ?? null;
      semesterStart = toDay(current.startTime);
      semesterEnd = toDay(current.endTime);
    }
  } catch {
    // 学期接口失败不致命：下面用兜底窗口。
  }

  const behaviorStart = new Date(now);
  behaviorStart.setDate(behaviorStart.getDate() - 30);

  const weekStart = new Date(now);
  const dow = (weekStart.getDay() + 6) % 7; // 周一=0
  weekStart.setDate(weekStart.getDate() - dow);
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 6);

  return {
    uid,
    stage,
    semesterId,
    behavior: { startDay: dayString(behaviorStart), endDay: dayString(now) },
    taskWindow: {
      weekType: 4,
      startTime: semesterStart || dayString(behaviorStart),
      endTime: semesterEnd || dayString(now),
    },
    week: {
      startTime: `${dayString(weekStart)} 00:00:00`,
      endTime: `${dayString(weekEnd)} 23:59:59`,
    },
  };
}

// ---------------------------------------------------------------------------
// 每板块的接口清单
// ---------------------------------------------------------------------------

const buildGroups = (ctx) => ({
  growth: [
    { label: '指标树', path: '/api/capture/findTreeView' },
    { label: '记录类型', path: '/api/capture/getTypeWork' },
    { label: '常规标签', path: '/api/capture/selectAllRegularLabel' },
    { label: '学年', path: '/api/schoolYear' },
    { label: '学年与学期', path: '/api/listYearAndSemester' },
    { label: '成长记录可用学期', path: '/api/growthRecord/semesterList' },
  ],
  evaluation: [
    {
      label: '学业进展（课程与成绩）',
      path: '/api/listCourseAndScoreBySemId',
      query: { studentUserId: ctx.uid, semesterId: ctx.semesterId },
    },
    {
      label: '任务达成率设置',
      path: '/api/taskRateSettings/resolve',
      query: { studentId: ctx.uid },
    },
    {
      label: '行为类型（可用）',
      path: '/calendar/api/newBehaviorRecord/listBehaviorAllUseType',
      query: {
        stage: ctx.stage,
        filterEvaluator: 'false',
        includeRecordUsedBehavior: 'true',
        reportType: 'student',
        stuId: ctx.uid,
        scopeType: 'semester',
        semesterId: ctx.semesterId,
        ...ctx.behavior,
      },
    },
    {
      label: '学生勋章',
      path: '/calendar/api/newBehaviorRecord/listStudentBadge',
      query: { studentId: ctx.uid, ...ctx.behavior },
    },
    {
      label: '行为树',
      path: '/calendar/api/newBehaviorRecord/listBehaviorTree',
      query: { module: 3, stage: ctx.stage },
    },
    {
      label: '行为配置（学校）',
      path: '/calendar/api/rank/getSchoolConfig',
      query: { stage: ctx.stage },
    },
    {
      label: '导师评分',
      path: '/calendar/api/statistics/stu/tutor',
      query: { stuId: ctx.uid },
    },
    {
      label: '学科列表',
      path: '/calendar/api/behaviorRecord/listSubjectByStage',
      query: { stage: ctx.stage },
    },
    {
      label: '行为配置权限',
      path: '/calendar/api/newBehaviorRecord/checkStageConfigPermission',
      query: { stage: ctx.stage },
    },
    { label: '素养卡片', domain: 'evaluation', path: '/api/card_list' },
    { label: '学期列表', domain: 'evaluation', path: '/api/all/semester' },
    {
      label: '评价维度',
      domain: 'evaluation',
      path: '/api/evaluation/criterion/list',
    },
    { label: '学段', domain: 'evaluation', path: '/api/power/stageList' },
    {
      label: '荣誉活动',
      domain: 'evaluation',
      path: '/api/honor/applyHonorActivityList',
      query: { pageNum: 1, pageSize: 20 },
    },
  ],
  future: [
    {
      label: '升学权限',
      path: '/api/enrolmentPlan/acl',
      query: { code: 'enrolmentTutor' },
    },
    { label: '学生信息', path: '/api/enrolmentPlan/studentInfo' },
    { label: '学年列表', path: '/api/enrolmentPlan/schoolYearList' },
    { label: '年级列表', path: '/api/enrolmentPlan/gradeList' },
    { label: '国家', path: '/api/enrolmentPlan/country' },
    { label: '专业方向', path: '/api/enrolmentPlan/specialtyTypeList' },
    {
      label: '选校单（目标院校）',
      path: '/api/enrolmentPlan/targetSchoolByStudent',
      query: { pageSize: 30, pageNum: 1 },
    },
    { label: '规划清单', path: '/api/enrolmentPlan/getPlanList' },
    { label: '成绩单权限', path: '/api/enrolmentPlan/permission' },
    { label: '档案类型', path: '/api/enrolmentPlan/fileTypeList' },
    { label: '档案数量', path: '/api/enrolmentPlan/fileTypeListNum' },
    { label: '档案信息', path: '/api/enrolmentPlan/fileType/infoList' },
    {
      label: '标化考试数量',
      path: '/api/standardizedTest/numByStudent',
      query: { standardizedTestCategory: 'language' },
    },
  ],
  task: [
    {
      label: '本学期课程',
      path: '/api/course/listCoursesBySemId',
      query: { semId: ctx.semesterId },
    },
    {
      label: '作业列表',
      path: '/api/getAllTasks',
      query: { inCludeTaskStatus: 0, pageNum: 1, pageSize: 10, sortType: 2 },
    },
    { label: '作业计数', path: '/api/taskPublish/getTaskCountForStudent' },
    {
      label: '每日作业量',
      path: '/api/getTaskDataCount',
      query: { studentId: ctx.uid, ...ctx.taskWindow },
    },
    {
      label: '作业统计',
      path: '/api/studentHomeworkCourseStatistics',
      query: { studentId: ctx.uid, ...ctx.taskWindow },
    },
    {
      label: '作业课程',
      path: '/api/studentHomeworkCourses',
      query: { studentId: ctx.uid },
    },
    {
      label: '提交率概览',
      path: '/api/studentInfoAndSubmissionRate',
      query: { studentId: ctx.uid, ...ctx.taskWindow },
    },
    {
      label: '按课程提交率',
      path: '/api/taskSubmissionRateGroupByCourse',
      query: { studentId: ctx.uid, ...ctx.taskWindow },
    },
    { label: '学期列表', path: '/api/board/getYearAndSemesterList' },
    {
      label: '任务日历',
      path: '/api/taskPublish/taskCalendar',
      query: {
        'doTaskStatusId[0]': 1,
        'doTaskStatusId[1]': 2,
        'doTaskStatusId[2]': 3,
        'doTaskStatusId[3]': 4,
        ...ctx.week,
      },
    },
  ],
});

const DOMAIN_BASE = {
  task: undefined,
  evaluation: 'https://evaluation.yungu.org',
  profile: 'https://profile.yungu.org',
  ai: 'https://ai.yungu.org',
  'smart-scheduling': 'https://smart-scheduling.yungu.org',
  newphoto: 'https://newphoto.yungu.org',
  leave: 'https://leave.yungu.org',
};

/** 选择一个接口：成功判定沿用云谷信封（status + code）。 */
async function fetchSection(spec) {
  const domain = spec.domain || 'task';
  try {
    const result = await yunguRequest(spec.path, {
      baseUrl: DOMAIN_BASE[domain],
      query: spec.query,
    });
    const ok = result.status !== false && (result.code === 0 || result.code === 1001 || result.code === undefined);
    return {
      ...spec,
      domain,
      ok,
      code: result.code ?? null,
      message: result.message || null,
      content: ok ? result.content : null,
    };
  } catch (error) {
    return {
      ...spec,
      domain,
      ok: false,
      code: error?.reason || 'error',
      message: error?.message || String(error),
      content: null,
    };
  }
}

/** 选中板块：不传或传未知值一律当「全部」。 */
export function selectGroups(group) {
  const wanted = String(group || '')
    .split(/[,\s]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const keys = Object.keys(SNAPSHOT_GROUPS);
  if (!wanted.length) return keys;
  const picked = keys.filter((key) => wanted.includes(key));
  return picked.length ? picked : keys;
}

async function existingHash(relativePath) {
  try {
    const raw = await readFile(resolveVaultPath(relativePath), 'utf8');
    const match = raw.match(/^Content-Hash:\s*(\S+)/m);
    return match ? match[1] : null;
  } catch {
    return null; // 文件不存在
  }
}

/**
 * 抓一个板块，返回一页快照（或 null：auto 且内容没变）。
 * @returns {Promise<object|null>}
 */
export async function buildGroupNote(key, ctx, { auto, capturedAt }) {
  const groupLabel = SNAPSHOT_GROUPS[key];
  const specs = buildGroups(ctx)[key] || [];
  const sections = [];
  for (const spec of specs) {
    sections.push(await fetchSection(spec));
  }

  const body = renderGroupBody({ groupLabel, capturedAt, sections });
  const hash = hashContent(body.replace(/抓取于：.*/g, ''));
  const relativePath = `yungu/${groupLabel}/快照.md`;

  if (auto && (await existingHash(relativePath)) === hash) return null;

  const okCount = sections.filter((section) => section.ok).length;
  return {
    title: `云谷快照 · ${groupLabel}`,
    dir: 'yungu',
    source: meta.id,
    relativePath,
    frontmatter: {
      type: 'source',
      title: `云谷快照 · ${groupLabel}`,
      Source: 'yungu',
      Group: key,
      Endpoints: sections.length,
      Ok: okCount,
      Failed: sections.length - okCount || null,
      'Content-Hash': hash,
      FetchedAt: capturedAt,
      tags: ['yungu', '快照', groupLabel],
    },
    body,
  };
}

/**
 * 来源入口：lib/fetch/store.js 逐页落盘。
 * @param {{group?: string, auto?: boolean}} [params]
 * @returns {Promise<object[]>}
 */
export async function capture(params = {}) {
  const keys = selectGroups(params.group);
  const capturedAt = new Date().toISOString();
  let ctx;
  try {
    ctx = await resolveContext(new Date(capturedAt));
  } catch (error) {
    throw new CaptureError(
      `读云谷会话失败：${error?.message || error}。先确认 ~/.yungu/session.json 的会话还有效`,
      { status: 502, cause: error },
    );
  }

  const notes = [];
  for (const key of keys) {
    const note = await buildGroupNote(key, ctx, {
      auto: params.auto === true,
      capturedAt,
    });
    if (note) notes.push(note);
  }

  if (!notes.length) {
    throw new CaptureError('云谷快照和上次一样，没有新内容', {
      status: 404,
      noop: true,
    });
  }
  return notes;
}
