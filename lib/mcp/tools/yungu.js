/**
 * lib/mcp/tools/yungu.js — 云谷域只读工具。
 *
 * 三条线：
 *  1. 复用 yunguAgentTools 里既有的 4 个只读工具（作业列表/详情、下载、下载列表）
 *     和提交闸门 yungu_submit_prepare。
 *  2. 课表 / 当前状态 / 采集器状态三个快照工具。
 *  3. 附件理解：yungu_read_attachment（把附件正文读出来，图片按图像内容返回）、
 *     yungu_get_task_context（一次拿到要求正文 + 附件清单 + 作答纪律）、
 *     yungu_get_submission（我提交了什么）。
 *
 * 全部只读或仅生成待确认记录。附件理解走 lib/hermes/extractContent，和
 * /api/hermes/attachments/extract 共用同一条提取管线。
 */

import { agentTools as coreYunguTools } from '@/lib/mcp/yunguAgentTools';
import {
  readStatus,
  readSnapshot,
  taskEntries,
  findTask,
  isPending,
  isSettled,
  submissionSummary,
  descriptionToText,
} from '@/lib/yungu/snapshots';
import { computeNowClass } from '@/lib/yungu/currentClass';
import { getTaskResult } from '@/lib/yungu/client';
import { detectContentType, extensionOf } from '@/lib/yungu/contentType';
import { extractTextFromBuffer } from '@/lib/hermes/extractContent';
import {
  getRenderedPage,
  getScannedPages,
  looksImageOnly,
  readCachedPdf,
} from '@/lib/hermes/pdfPages';
import { ocrImage } from '@/lib/hermes/ocr';
import {
  isExtractable,
  isImage,
  previewsAsPdf,
} from '@/lib/hermes/attachmentTypes';
import { defineTool } from './index.js';

const FILE_HOST = 'https://task.yungu.org';
const READ_TIMEOUT_MS = 90_000;
/**
 * 附件读取上限，50MB 提到 150MB。
 *
 * 50MB 是当年按「整份读进内存」定的，结果把老师发的课件整份挡在门外：实测
 * `2026 Design In General Lesson 01-Full Slides with Notes.pdf` 是 92.5MB，
 * `费孝通《美国人的性格》.pdf` 是 38.8MB，前者直接 `too_large` 读不到。
 * 现在按流计数，超了立刻断，不再信 content-length（云谷 302 到 OSS 之后 HEAD
 * 根本没有长度头），所以上限可以放宽。宿主侧容器没有内存上限，150MB 的 Buffer
 * 加上 pdfjs 的瞬时开销仍在安全区。
 */
const MAX_READ_BYTES = 150 * 1024 * 1024;

/**
 * 反捏造纪律。页面注入的 contextProvider 里那段是它的客户端副本；这里是
 * 服务端权威版本，同时用于 yungu_get_task_context 的返回和 MCP
 * initialize.instructions，让 agent 在任意入口都守同一条线。
 */
export const ASSIGNMENT_DISCIPLINE = [
  '【作答纪律】',
  '1. 只能以我提供的作业要求正文和附件正文为依据。这两者之外的任何内容（你的先验知识、网上常见答案、其他作业的套路）都不得当作这条作业的依据。',
  '2. 如果要求正文或附件里没写清楚、不足以唯一确定答案，直接说「这道题的要求不足以确定答案，缺少 XXX」，并告诉我需要补充什么。不要用听起来合理的内容填补空白。',
  '3. 引用原文时，标出它出自「要求正文」还是哪个附件，方便我核对。',
  '4. 你读不到的附件必须明确说明读不到，不要凭文件名猜测内容。',
  '5. 结论要可核对：给出推理或计算过程，让我能自己判断对错。',
  '6. 如果你确信我的要求本身就是错的，请直接说，不要顺着错误前提往下推。',
].join('\n');

function extOf(name) {
  return extensionOf(name);
}

/** 按名字判断是否可能有正文可读（与客户端 contextProvider 同一套判定）。 */
function readableByName(name) {
  const ext = extOf(name);
  return isExtractable(ext) || isImage(ext) || previewsAsPdf(ext);
}

/** 从快照的作业附件里按 id 找；找不到返回 null。 */
function findSnapshotAttachment(attachmentId) {
  const snapshot = readSnapshot('tasks.json');
  for (const task of taskEntries(snapshot)) {
    const hit = (task.attachments || []).find(
      (a) => String(a.id) === String(attachmentId),
    );
    if (hit) return hit;
  }
  return null;
}

async function findSubmissionAttachment(taskPublishId, attachmentId) {
  if (!taskPublishId) return null;
  try {
    const result = await getTaskResult(taskPublishId);
    const files = Array.isArray(result?.fileList) ? result.fileList : [];
    const hit = files.find(
      (file) => String(file.fileId ?? file.id ?? '') === String(attachmentId),
    );
    if (!hit) return null;
    return {
      id: String(hit.fileId ?? hit.id),
      name: hit.fileName ?? hit.name ?? '未命名文件',
    };
  } catch {
    return null;
  }
}

/**
 * 经云谷预览端点取字节。preview_file 会把 Office/iWork/EPUB 转成 PDF，
 * 所以文档类拿到的就是可直接送进 PDF 提取器的字节。
 */
/**
 * 流式读取并计数，超过上限立即失败。
 *
 * 为什么不 `res.arrayBuffer()` 一把梭：那会先把整个文件吃进内存再判长度，
 * 一个 200MB 的附件足以把进程顶掉；而云谷的预览端点会 302 到 OSS，HEAD 里
 * 常常没有 content-length，靠声明长度也挡不住。
 *
 * @param {AsyncIterable<Uint8Array>} source Response.body
 * @returns {Promise<Buffer>}
 * @throws {Error} `.reason = 'too_large'`
 */
export async function readCappedBody(source, capBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of source) {
    const piece = Buffer.from(chunk);
    total += piece.byteLength;
    if (total > capBytes) {
      const error = new Error(
        `附件超过 ${Math.round(capBytes / 1048576)}MB 上限（读到 ${Math.round(total / 1048576)}MB 时停止）`,
      );
      error.reason = 'too_large';
      throw error;
    }
    chunks.push(piece);
  }
  return Buffer.concat(chunks, total);
}

async function fetchAttachmentBytes(attachmentId) {
  const upstream = `${FILE_HOST}/api/preview_file?id=${encodeURIComponent(attachmentId)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const res = await fetch(upstream, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { accept: '*/*' },
    });
    if (!res.ok) {
      const error = new Error(`云谷附件上游返回 ${res.status}`);
      error.reason = 'upstream_error';
      throw error;
    }
    let buffer;
    try {
      if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
        buffer = await readCappedBody(res.body, MAX_READ_BYTES);
      } else {
        // 少数实现给不出可读流（或空响应），退回一次性缓冲
        buffer = Buffer.from(await res.arrayBuffer());
        if (buffer.byteLength > MAX_READ_BYTES) {
          const error = new Error(
            `附件超过 ${Math.round(MAX_READ_BYTES / 1048576)}MB 上限`,
          );
          error.reason = 'too_large';
          throw error;
        }
      }
    } finally {
      // 超上限时是提前 break 出来的，连接必须断掉，不然半截响应会占着池
      if (!controller.signal.aborted) controller.abort();
    }
    return { buffer, contentType: res.headers.get('content-type') || '' };
  } finally {
    clearTimeout(timer);
  }
}

function badArgs(message) {
  const error = new Error(message);
  error.reason = 'bad_args';
  return error;
}

async function getSchedule() {
  const snapshot = readSnapshot('schedule.json');
  return {
    weekStart: snapshot.weekStart ?? null,
    weekEnd: snapshot.weekEnd ?? null,
    calendarName: snapshot.calendarName ?? null,
    total: snapshot.total ?? 0,
    courses: snapshot.courses ?? 0,
    fetchedAt: snapshot.fetchedAt ?? null,
    collectorOk: snapshot.ok ?? null,
    days: scheduleDays(snapshot),
  };
}

export function scheduleDays(snapshot) {
  return (Array.isArray(snapshot?.days) ? snapshot.days : []).map((day) => ({
    date: day.date,
    dayName: day.dayName,
    entries: (Array.isArray(day.entries) ? day.entries : []).map((entry) => ({
      start: entry.start,
      end: entry.end,
      // name/location 一定要带出去：快照里本来就有科目名和教室，早先这里只留
      // 时间段，模型拿到后只能答「12:10-12:50 有课」，或者干脆误判成「快照没有
      // 课程名」再让用户自己去 App 查——科目名是这条课表最该回答的东西。
      name: entry.name ?? null,
      location: entry.location ?? null,
      course: Boolean(entry.isCourse),
    })),
  }));
}

async function getNowClass() {
  const schedule = readSnapshot('schedule.json');
  const now = new Date();
  const result = computeNowClass(schedule, now);
  const course = (c) =>
    c
      ? {
          start: c.start,
          end: c.end,
          name: c.name ?? null,
          location: c.location ?? null,
          course: Boolean(c.isCourse),
        }
      : null;
  return {
    state: result.state,
    today: result.today,
    dayName: result.dayName || undefined,
    now: now.toISOString(),
    current: course(result.current),
    next: course(result.next),
    endsInMin: result.endsInMin ?? null,
    startsInMin: result.startsInMin ?? null,
    tomorrow: course(result.tomorrow),
    weekStart: schedule.weekStart ?? null,
    weekEnd: schedule.weekEnd ?? null,
  };
}

/**
 * 采集器自检。
 *
 * 这里原先直接读 `ok / taskCount / pendingCount / tasksFetchedAt /
 * scheduleFetchedAt`，而采集器（services/yungu-bridge/collector.mjs）写的是
 * `tasksOk / lastTaskRunAt / lastScheduleSync / unreadMessages`，一个都对不上，
 * 结果这个工具永远返回 ok:false + taskCount:0 —— 而它的描述又写着「作业数据
 * 可疑或过期时先调这个」，等于唯一的自查入口常年报假警。
 * 计数改成从快照实时算，字段名两套都认：新采集器会补写这几个字段，
 * 老镜像里跑起来的工具也不依赖它。
 */
async function getYunguStatus() {
  const status = readStatus();
  const tasksSnapshot = readSnapshot('tasks.json');
  const scheduleSnapshot = readSnapshot('schedule.json');
  const tasks = taskEntries(tasksSnapshot);
  const pendingCount = tasks.filter(isPending).length;
  const scheduleAt =
    scheduleSnapshot?.fetchedAt ??
    status?.lastScheduleSync ??
    status?.scheduleFetchedAt ??
    null;

  return {
    ok: status?.ok ?? status?.tasksOk ?? tasks.length > 0,
    sessionValid: status?.sessionValid ?? null,
    taskCount: tasks.length,
    pendingCount,
    submittedCount: tasks.length - pendingCount,
    pendingDefinition:
      'pendingCount = doTaskStatus 为 未交 或 待修改 的条数（已确认=老师批完，算完成态）',
    tasksFetchedAt:
      tasksSnapshot?.fetchedAt ??
      status?.tasksFetchedAt ??
      status?.fetchedAt ??
      null,
    scheduleFetchedAt: scheduleAt,
    lastTaskRunAt: status?.lastTaskRunAt ?? null,
    lastScheduleRunAt: scheduleAt,
    lastMessageRunAt: status?.lastMessageRunAt ?? null,
    unreadMessages: status?.unreadMessages ?? null,
    // 会话过期时采集器写 reason（例如「请刷新！」）；这时快照不再更新，数字会停在最后一次
    sessionReason:
      status?.sessionValid === false ? (status?.reason ?? null) : null,
    staleSnapshot: status?.stale ?? null,
  };
}

/* ───────────────────────── 附件理解 ───────────────────────── */

/**
 * 页面图一次最多给多少字节（PNG 原文，不含 base64 膨胀）。
 * 6 页扫描件能到 3-5MB，base64 后翻 4/3；再往下加页数对答题没什么帮助，
 * 却会把这条 MCP 响应顶到十几 MB。超了就少给几页，并在 note 里说清楚。
 */
const MAX_PAGE_BYTES_TOTAL = 6 * 1024 * 1024;

/**
 * 扫描件 / 图片型 PDF：文字层几乎没内容，只能把页面渲染成图片给模型看。
 *
 * 交回来的 kind 是 `scanned`，并把每页作为 image block 附在同一条消息里
 * （和 `kind:'image'` 那条一样的通道）。页面同时落盘缓存，于是「问 Hermes」
 * 面板那一路可以按 `?page=N` 逐页取走，不必把 base64 塞进作业简报。
 *
 * @returns {Promise<object|null>} 渲染不了（镜像缺 poppler 等）就返回 null，
 *   调用方退回原来的报错，绝不因为渲染器的问题把已经拿到的文字层弄丢
 */
async function renderScannedPages({
  base,
  buffer,
  text = '',
  knownPageCount = 0,
  asContent = true,
}) {
  let scanned;
  try {
    scanned = await getScannedPages({
      attachmentId: base.attachmentId,
      buffer,
    });
  } catch {
    return null;
  }
  if (!scanned?.pages?.length) return null;

  // 只有真要把图交给模型时才需要压字节数；简报那一路 base64 是要丢掉的
  const pages = [];
  let rawBytes = 0;
  for (const page of scanned.pages) {
    if (asContent && rawBytes + page.buffer.byteLength > MAX_PAGE_BYTES_TOTAL) {
      break;
    }
    rawBytes += page.buffer.byteLength;
    pages.push(page);
  }
  if (!pages.length) return null;

  const listed = pages.map((p) => p.page);
  // pdfinfo 挂掉时 getScannedPages 报不出总页数，退回 pdfjs 给的页数
  const total = scanned.pageCount || knownPageCount || pages.length;
  const notAttached = Math.max(0, total - pages.length);
  const payload = {
    ...base,
    kind: 'scanned',
    pageCount: total,
    pages: listed,
    text: text || '',
    note:
      `这份 PDF 的文字层几乎为空（扫描件 / 内容在图上）。第 ${listed.join('、')} 页` +
      (asContent
        ? '已渲染成图片附在本条消息里，'
        : '已渲染好，随本条消息作为图片附上，') +
      '请直接阅读图中内容（题干、表格、手写批注）作答。' +
      (notAttached > 0 ? `共 ${total} 页，其余 ${notAttached} 页未附。` : ''),
  };
  // 简报那一路：页面图已经落盘，面板随后按 ?page=N 来取，不必把 base64 塞进正文
  if (!asContent) return payload;
  return {
    __mcpContent: [
      { type: 'text', text: JSON.stringify(payload, null, 2) },
      ...pages.map((p) => ({
        type: 'image',
        data: p.buffer.toString('base64'),
        mimeType: 'image/png',
      })),
    ],
  };
}

/**
 * 导出的原因：`问 Hermes` 面板要在服务端把「要求正文 + 全部附件正文」拼成
 * 一条上下文消息发给 Hermes（app/api/yungu/task/[id]/brief）。那条路径和
 * MCP 工具必须读到同一份内容，所以复用这里的实现，不再各写一份提取逻辑。
 */
export async function readAttachment(args) {
  const attachmentId = String(args?.attachmentId ?? '').trim();
  if (!/^\d+$/.test(attachmentId)) {
    throw badArgs(
      'attachmentId 必须为数字（来自 yungu_get_task / yungu_get_submission）',
    );
  }
  const taskPublishId = String(args?.taskPublishId ?? '').trim();
  // 内部参数（不在工具 schema 里，agent 传不进来）：'cache' = 只把页面图落盘，
  // 不把 base64 交回去。「问 Hermes」面板用它，避免每发一条消息白算几 MB 又丢掉。
  const asContent = args?.pageImages !== 'cache';

  let name = null;
  let source = null;
  const fromSnapshot = findSnapshotAttachment(attachmentId);
  if (fromSnapshot) {
    name = fromSnapshot.name;
    source = 'task';
  } else {
    const fromSubmission = await findSubmissionAttachment(
      taskPublishId,
      attachmentId,
    );
    if (fromSubmission) {
      name = fromSubmission.name;
      source = 'submission';
    }
  }
  if (!name) {
    const error = new Error(
      `找不到附件 ${attachmentId}` +
        (taskPublishId ? `（已查作业 ${taskPublishId} 的提交记录）` : '') +
        `。这个工具只读【作业附件】（作业要求附件 + 我的提交附件，来自 yungu_get_task_context / yungu_get_submission 返回的 id）。` +
        `课件（courseware）文件不在此列：请改用 yungu_courseware_list / yungu_courseware_download，` +
        `或用 yungu_list_tasks + yungu_get_task_context 拿到正确的作业附件 id 再来读。`,
    );
    error.reason = 'unknown_attachment';
    throw error;
  }

  // 显式点名某一页：只回那一页的 PNG，不跑文字提取。
  // 长扫描件/整本书默认只给前 6 页，看完不够就用这个往上翻页（页码从 1 起）。
  const pageArg = String(args?.page ?? '').trim();
  if (pageArg) {
    const wantPage = Number.parseInt(pageArg, 10);
    if (!Number.isInteger(wantPage) || wantPage < 1) {
      throw badArgs('page 必须是从 1 开始的整数（页数见返回里的 pageCount）');
    }
    const dpiArg = Number.parseInt(args?.dpi, 10);
    const rendered = await getRenderedPage({
      attachmentId,
      page: wantPage,
      // 分辨率自己夹：lib/mcp/validate.js 不认 minimum/maximum，agent 给 800 也收得下
      dpi: Number.isFinite(dpiArg)
        ? Math.min(200, Math.max(72, dpiArg))
        : undefined,
    }).catch((error) => {
      if (error?.code === 'renderer_missing') {
        const wrapped = new Error(
          '需要把页面渲染成图片来读，但运行环境没有 PDF 渲染器（poppler-utils）',
        );
        wrapped.reason = 'renderer_missing';
        throw wrapped;
      }
      error.reason = error.code || 'render_failed';
      throw error;
    });
    return {
      __mcpContent: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              attachmentId,
              name,
              source,
              kind: 'page',
              page: rendered.page,
              pageCount: rendered.pageCount,
              note: `这是「${name}」第 ${rendered.page} 页的页面图。`,
            },
            null,
            2,
          ),
        },
        {
          type: 'image',
          data: rendered.buffer.toString('base64'),
          mimeType: 'image/png',
        },
      ],
    };
  }

  // 上一轮渲染扫描件时这份 PDF 已经落进 page-cache，就直接读盘：附件字节按 id
  // 不会变，而重建简报每条消息都要它一次（大文件省下的是整秒级的等待）
  const cachedPdf = await readCachedPdf(attachmentId);
  const { buffer, contentType } = cachedPdf
    ? { buffer: cachedPdf, contentType: 'application/pdf' }
    : await fetchAttachmentBytes(attachmentId);
  const ext = extOf(name);
  const mime = detectContentType(buffer.subarray(0, 16), ext, contentType);
  const base = {
    attachmentId,
    name,
    source,
    bytes: buffer.byteLength,
    contentType: mime,
  };
  let result;
  let scanError = null;
  try {
    result = await extractTextFromBuffer(buffer, {
      filename: name,
      mime,
      extension: ext,
    });
  } catch (error) {
    // 空文字层但知道页数 = 扫描件，还有一条「渲染成图片」的路可走；
    // 其它错误（坏 PDF、没有管道）照原样抛
    if (error.code === 'empty' && error.pageCount) scanError = error;
    else {
      error.reason = error.code || 'extract_failed';
      throw error;
    }
  }
  if (scanError) {
    const scanned = await renderScannedPages({
      base,
      buffer,
      knownPageCount: scanError.pageCount,
      asContent,
    });
    if (scanned) return scanned;
    scanError.reason = scanError.code;
    throw scanError;
  }

  if (result.kind === 'image') {
    // Vision-capable models read the attached image block directly. As a
    // fallback for models that can't, run offline OCR so the text is still
    // available; both are returned and the caller picks what it can use.
    const ocrText = await ocrImage(buffer, { extension: ext });
    const payload = {
      ...base,
      kind: 'image',
      note: '图片附件，已作为图像内容（image block）附在本条消息里，请直接阅读图中内容（文字、图表、手写、界面截图等），并结合作业要求作答。',
    };
    if (ocrText) {
      payload.ocrText = ocrText;
      payload.note +=
        ' 若无法直接看图，可用 ocrText 字段里的离线 OCR 文字（可能有识别误差）。';
    }
    return {
      __mcpContent: [
        { type: 'text', text: JSON.stringify(payload, null, 2) },
        {
          type: 'image',
          data: buffer.toString('base64'),
          mimeType: mime.startsWith('image/') ? mime : 'image/png',
        },
      ],
    };
  }

  // 文字层很薄但确实有几页（实测 6 个附件的「正文」只有 150-260 字，内容在图上）：
  // 正文照给，另外把页面图附上，模型两样都能看
  if (
    result.kind === 'pdf' &&
    looksImageOnly({
      chars: result.text.length,
      pageCount: result.pageCount,
    })
  ) {
    const scanned = await renderScannedPages({
      base,
      buffer,
      text: result.text,
      knownPageCount: result.pageCount,
      asContent,
    });
    if (scanned) return scanned;
  }

  return {
    ...base,
    kind: result.kind,
    truncated: result.truncated,
    text: result.text,
    ...(result.pageCount ? { pageCount: result.pageCount } : {}),
  };
}

export async function getTaskContext(args) {
  const taskPublishId = String(args?.taskPublishId ?? '').trim();
  if (!taskPublishId) throw badArgs('缺少 taskPublishId');
  const snapshot = readSnapshot('tasks.json');
  const task = findTask(snapshot, taskPublishId);
  if (!task) {
    const error = new Error(`任务 ${taskPublishId} 不在作业列表中`);
    error.reason = 'unknown_task';
    throw error;
  }

  const attachments = (task.attachments || []).map((a) => {
    const id = a.id ?? null;
    return {
      id,
      name: a.name,
      size: a.size ?? null,
      readable: id ? readableByName(a.name) : false,
      readHint: id
        ? `yungu_read_attachment({ "attachmentId": "${id}" })`
        : '外链，无文件 id，无法读取正文',
    };
  });

  return {
    taskPublishId: task.taskPublishId,
    taskId: task.taskId ?? null,
    title: task.title,
    url: `/yungu/task/${taskPublishId}`,
    courseName: task.courseName ?? null,
    doTaskStatus: task.doTaskStatus ?? null,
    ifTimeout: Boolean(task.ifTimeout),
    needEnclosure: Boolean(task.needEnclosure),
    deadline: task.deadline ?? null,
    publishTime: task.publishTime ?? null,
    unCommitedStudentCount: task.unCommitedStudentCount ?? null,
    taskTotalStudentCount: task.taskTotalStudentCount ?? null,
    studentCountNote:
      'unCommitedStudentCount / taskTotalStudentCount 是全班口径，不是我的提交状态；我交没交只看 doTaskStatus。',
    settled: isSettled(task),
    requirementText:
      descriptionToText(task.taskDescription) || '（无文字要求）',
    attachments,
    submissionHint: `如需了解我已提交的内容，调用 yungu_get_submission({ "taskPublishId": "${taskPublishId}" })`,
    discipline: ASSIGNMENT_DISCIPLINE,
  };
}

/**
 * 给出「在工作台打开这条作业」的可点击链接。MCP 工具本身不能驱动浏览器，
 * 所以这里只返回 URL，让模型在回答里以 [标题](/yungu/task/xxx) 形式给出；
 * 工作台的 Markdown 渲染器会把站内链接交给 Next router 做无刷新跳转。
 */
async function openTask(args) {
  const taskPublishId = String(args?.taskPublishId ?? '').trim();
  if (!taskPublishId) throw badArgs('缺少 taskPublishId');
  const snapshot = readSnapshot('tasks.json');
  const task = findTask(snapshot, taskPublishId);
  if (!task) {
    const error = new Error(`任务 ${taskPublishId} 不在作业列表中`);
    error.reason = 'unknown_task';
    throw error;
  }
  const url = `/yungu/task/${taskPublishId}`;
  return {
    taskPublishId,
    title: task.title,
    url,
    instruction: `若用户想看这条作业，在回答里原样给出这个可点击链接：[打开作业「${task.title}」](${url})（工作台内点击即跳转）。`,
  };
}

/** 同样导出给 taskBrief 复用，避免第二份「我提交了什么」的读取逻辑。 */
export async function getSubmission(args) {
  const taskPublishId = String(args?.taskPublishId ?? '').trim();
  if (!taskPublishId) throw badArgs('缺少 taskPublishId');
  let result;
  try {
    result = await getTaskResult(taskPublishId);
  } catch (error) {
    const wrapped = new Error(`读取提交记录失败：${error?.message || error}`);
    wrapped.reason = error?.reason || 'lookup_failed';
    throw wrapped;
  }
  const files = Array.isArray(result?.fileList) ? result.fileList : [];
  // 快照里的 doTaskStatus 才是「我到底交没交」的权威来源。云谷的
  // getTaskResult 只返回在线提交内容；纸质交、课上交、老师手动标记的作业
  // 状态已是 已交/已确认，接口却返回空壳。只看接口会把它们误判成没交。
  const snapshot = readSnapshot('tasks.json');
  const task = findTask(snapshot, taskPublishId);
  const summary = submissionSummary(task, result);
  return {
    taskPublishId,
    title: task?.title ?? null,
    doTaskStatus: summary.doTaskStatus,
    submitted: summary.submitted,
    ...(summary.settled && !summary.hasOnlineRecord
      ? {
          note:
            '平台没有在线提交内容，但作业状态是「' +
            summary.doTaskStatus +
            '」，属于完成态（可能是纸质提交、课上提交或老师标记）。不要据此回答「没交」。',
        }
      : {}),
    modifiedTime: result?.modifiedTime ?? null,
    content: result?.content || null,
    files: files.map((file) => {
      const id = file.fileId ?? file.id ?? null;
      return {
        id: id == null ? null : String(id),
        name: file.fileName ?? file.name ?? '未命名文件',
        size: file.fileSize ?? file.size ?? null,
        readHint:
          id == null
            ? null
            : `yungu_read_attachment({ "attachmentId": "${id}", "taskPublishId": "${taskPublishId}" })`,
      };
    }),
  };
}

export const yunguTools = [
  ...coreYunguTools,
  defineTool({
    name: 'yungu_get_schedule',
    description:
      '读取云谷当前一周课表快照（采集器已抓好的 JSON），含每天的各时间点安排（start/end 起止时间、' +
      'name 科目/事项名称、location 教室场地、course 是否算课程）。别人问「今天/明天有什么课」直接报 name。只读。',
    inputSchema: {},
    handler: getSchedule,
  }),
  defineTool({
    name: 'yungu_get_now',
    description:
      '基于课表快照判断当前状态：上课中 / 下一节 / 全天结束 / 数据未覆盖。返回现在时间，以及当前/下一节的 ' +
      'name（科目名）、start/end（起止时间）、location（教室场地）。回答「现在上什么课/下节什么课」时，' +
      '直接报 name 和 location，不要只说时间段、也不要让用户回 App 自己看。只读。',
    inputSchema: {},
    handler: getNowClass,
  }),
  defineTool({
    name: 'yungu_get_status',
    description:
      '读取云谷采集器自检：会话是否有效、作业/课表/消息快照的抓取时间与条数' +
      '（taskCount / pendingCount / submittedCount，pendingCount 只算 未交+待修改）。' +
      '怀疑作业数据过期、采集器停转或云谷会话失效时先调这个核对，再回答作业问题。只读。',
    inputSchema: {},
    handler: getYunguStatus,
  }),
  defineTool({
    name: 'yungu_get_task_context',
    description:
      '一次拿到一条作业的完整上下文：要求正文（去 HTML）、附件清单（含可读性与读取方式）、截止/提交状态，以及必须遵守的【作答纪律】。' +
      '回答任何与某条作业有关的问题前，先用它把要求和附件搞清楚；附件正文本身要用 yungu_read_attachment 逐个读取。只读。',
    inputSchema: {
      properties: {
        taskPublishId: {
          type: 'string',
          description: '作业的 taskPublishId（来自 yungu_list_tasks）',
        },
      },
      required: ['taskPublishId'],
    },
    handler: getTaskContext,
  }),
  defineTool({
    name: 'yungu_open_task',
    description:
      '取得某条作业在工作台里的可点击链接（形如 /yungu/task/<taskPublishId>），用于「帮我打开这条作业」。' +
      '返回 url 和一句使用说明；把链接按说明放进回答即可，点击后在工作台内无刷新跳转到作业详情页。只读。',
    inputSchema: {
      properties: {
        taskPublishId: { type: 'string', description: '作业的 taskPublishId' },
      },
      required: ['taskPublishId'],
    },
    handler: openTask,
  }),
  defineTool({
    name: 'yungu_read_attachment',
    description:
      '读取一个【作业附件】的正文并返回文本。范围仅限两类 id：作业要求附件（yungu_get_task_context 返回）' +
      '和我提交的附件（yungu_get_submission 返回，需带 taskPublishId）。课件（courseware）不归它管，用 yungu_courseware_list / yungu_courseware_download。' +
      '支持 PDF、Office、iWork(.pages/.numbers/.key)、EPUB、HTML、纯文本/代码、CSV 等；' +
      '图片（png/jpg/gif/webp）会作为图像内容（image block）返回，直接阅读图中内容。' +
      '扫描件/内容在图上的 PDF（文字层几乎为空）会返回 kind="scanned" 并把前几页渲染成 image block，' +
      '需要更多页时用 page 参数逐页取（页码见 pageCount）。只读。',
    inputSchema: {
      properties: {
        attachmentId: { type: 'string', description: '附件 id（数字）' },
        taskPublishId: {
          type: 'string',
          description: '可选：该附件属于哪条作业的提交（读“我提交的附件”时传）',
        },
        page: {
          type: 'number',
          description:
            '可选：只要这一页的页面图（扫描件 / 图上才有内容的 PDF）。从 1 开始的整数，页数见返回里的 pageCount',
        },
        dpi: {
          type: 'number',
          description:
            '可选：配合 page 用的分辨率，默认 110；小字看不清时给 150-200（超出会被夹到 72-200）',
        },
      },
      required: ['attachmentId'],
    },
    handler: readAttachment,
  }),
  defineTool({
    name: 'yungu_get_submission',
    description:
      '读取我在某条作业上的提交记录：doTaskStatus（是否已交的权威状态）、在线提交内容与附件、修改时间。' +
      '已交/已确认即使没有在线附件也算完成态（纸质或老师标记）；不要因为 files 为空就说不算提交。' +
      '要读这些附件的正文，用返回里的 readHint 调 yungu_read_attachment。只读。',
    inputSchema: {
      properties: {
        taskPublishId: { type: 'string', description: '作业的 taskPublishId' },
      },
      required: ['taskPublishId'],
    },
    handler: getSubmission,
  }),
];
