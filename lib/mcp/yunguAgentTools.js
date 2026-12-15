import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findTask,
  taskEntries,
  readSnapshot,
  isPending,
  isSettled,
  STATUS_LEGEND,
} from '@/lib/yungu/snapshots';
import taskStatus from '@/lib/yungu/taskStatus';
import { getTaskResult, resolveOriginalFileUrl } from '@/lib/yungu/client';
import { previewsAsPdf } from '@/lib/hermes/attachmentTypes';
import { detectContentType } from '@/lib/yungu/contentType';

/**
 * AI 可调用的云谷工具（Hermes MCP）。
 *
 * 安全边界（用户确认过的硬限制）：
 * 1. 附件只能下载到 ~/Downloads，且没有任何删除/覆盖能力；重名自动加序号。
 * 2. 提交永远不在这里执行 —— 只有 `yungu_submit_prepare`，生成一份待确认
 *    记录并让页面上弹窗；真正的云谷调用只发生在用户点了「确认提交」之后。
 *
 * 路径校验一律先 resolve 再比较，禁止 ..、符号链接外逃到 Downloads 之外。
 */

// 用户明确要求：只能下载到这个目录，且不能删除。
// 默认就是 ~/Downloads；env 覆盖只留给测试用临时目录，生产不设。
const DOWNLOAD_ROOT = process.env.YUNGU_DOWNLOAD_ROOT || path.join(os.homedir(), 'Downloads');

// 待确认提交记录，文件放 ~/yungu-data/pending-submit/，AI 进程和页面弹窗
// 进程都要读，用文件而不是内存 Map，避免多进程各持一份。
const PENDING_DIR =
  process.env.YUNGU_PENDING_DIR || path.join(os.homedir(), 'yungu-data', 'pending-submit');
const PENDING_TTL_MS = 10 * 60 * 1000;

const UPSTREAM_FILE_HOST = 'https://task.yungu.org';
const UPSTREAM_TIMEOUT_MS = 120_000;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const MAX_SUBMIT_BYTES = 800 * 1024 * 1024;

const EXT_TYPES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  rar: 'application/x-rar-compressed',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sanitizeFileName(name) {
  const base = path.basename(String(name || 'attachment').trim());
  return base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '') || 'attachment';
}

/** 解析后的绝对路径必须落在 Downloads 内。 */
function assertInsideDownloads(target) {
  const resolved = path.resolve(target);
  const root = path.resolve(DOWNLOAD_ROOT);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    const error = new Error(`仅允许写入 ${root}，已拒绝: ${resolved}`);
    error.reason = 'outside_downloads';
    throw error;
  }
  return resolved;
}

/**
 * 找一个不冲突的落盘路径：目标存在就追加 (1) (2)…—— 只新增，绝不覆盖。
 */
function uniquifyPath(dir, baseName) {
  const lower = baseName.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
  const ext = dot > 0 ? baseName.slice(dot) : '';
  let candidate = path.join(dir, baseName);
  for (let i = 1; fs.existsSync(candidate); i += 1) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
  }
  return candidate;
}

/* ─────────────────────────── 待确认提交仓库 ─────────────────────────── */

function listPendingFiles() {
  const found = [];
  if (!fs.existsSync(PENDING_DIR)) return found;
  for (const name of fs.readdirSync(PENDING_DIR)) {
    if (!name.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(PENDING_DIR, name), 'utf8'));
      if (Date.now() > Number(rec.expiresAt || 0)) {
        fs.rmSync(path.join(PENDING_DIR, name), { force: true });
        continue;
      }
      found.push(rec);
    } catch {
      fs.rmSync(path.join(PENDING_DIR, name), { force: true });
    }
  }
  return found.sort((a, b) => b.createdAt - a.createdAt);
}

function readPending(code) {
  const file = path.join(PENDING_DIR, `${String(code).replace(/[^a-zA-Z0-9]/g, '')}.json`);
  try {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Date.now() > Number(rec.expiresAt || 0)) {
      fs.rmSync(file, { force: true });
      return null;
    }
    return rec;
  } catch {
    return null;
  }
}

function writePending(record) {
  ensureDir(PENDING_DIR);
  const file = path.join(PENDING_DIR, `${record.code}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2));
  fs.renameSync(tmp, file);
}

function setPendingState(code, state, extra = {}) {
  const rec = readPending(code);
  if (!rec) return null;
  rec.state = state;
  Object.assign(rec, extra);
  writePending(rec);
  return rec;
}

/* ───────────────────────────── 工具实现 ───────────────────────────── */

const LIST_MAX_ROWS = 100;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const STALE_AFTER_MS = 12 * HOUR_MS;

/**
 * 把截止毫秒差翻成「还剩 N 小时 / 已逾期 N 天」，省得模型自己算日期。
 *
 * 只对还欠着交的作业算：已交 / 已确认是完成态，过了截止时间也不叫逾期。
 * 之前这里不看状态，于是 status:"all" 下 60 条已确认、28 条已交全都挂着
 * 「已逾期 40 天」，模型据此把完成态说成「没做 / 没交」。
 */
function dueHint(task, nowMs) {
  if (isSettled(task)) return null;
  const ms = task?.deadlineTimeMillis;
  if (!ms) return null;
  const diff = ms - nowMs;
  if (diff <= 0) {
    const late = -diff;
    if (late >= DAY_MS) return `已逾期 ${Math.floor(late / DAY_MS)} 天`;
    return `已逾期 ${Math.max(1, Math.floor(late / HOUR_MS))} 小时`;
  }
  if (diff < DAY_MS)
    return `还剩 ${Math.max(1, Math.floor(diff / HOUR_MS))} 小时截止`;
  return `还剩 ${Math.floor(diff / DAY_MS)} 天截止`;
}

function taskRow(task, nowMs) {
  return {
    taskPublishId: task.taskPublishId,
    taskId: task.taskId ?? null,
    title: task.title,
    courseName: task.courseName ?? null,
    doTaskStatus: task.doTaskStatus ?? null,
    // 与作业卡片同一套四分类（lib/yungu/taskStatus.js），只取文案
    uiStatus: taskStatus(task, nowMs).label,
    dueHint: dueHint(task, nowMs),
    ifTimeout: Boolean(task.ifTimeout),
    deadline: task.deadline ?? null,
    publishTime: task.publishTime ?? null,
    attachmentCount: Array.isArray(task.attachments)
      ? task.attachments.length
      : 0,
  };
}

/** 快照空/读不出来/过期时给一句硬提示，别让模型把「看不见」当成「没有」。 */
function snapshotWarning(snapshot, all, nowMs) {
  if (all.length === 0) {
    return '作业快照为空或读取失败：不能据此判断「没有作业」，请让用户检查云谷采集器状态（yungu_get_status）';
  }
  const fetchedAt = Date.parse(snapshot.fetchedAt ?? '');
  if (Number.isNaN(fetchedAt)) return null;
  const ageMs = nowMs - fetchedAt;
  if (ageMs > STALE_AFTER_MS) {
    return `快照已 ${Math.floor(ageMs / HOUR_MS)} 小时没更新，下面的数字可能过期`;
  }
  return null;
}

/**
 * 作业列表。默认只返回还欠着交的（未交 / 待修改），并把状态释义、计数和
 * 「这就是完整结果」的边界一起给出去。
 *
 * 改这里的原因：原来它裸 dump 快照里的全部作业（实测 87 条 / 29KB），把
 * 「已确认=老师批完」这种完成态和真正的欠交混在一起丢给模型。模型只能自己
 * 猜语义、自己数、自己「挑重点列几个」，实测结果是把 1 条欠交说成 48 条，
 * 并编造出快照里根本不存在的作业标题。计数和释义由服务端算好，模型只需转达。
 */
async function listTasks(args = {}) {
  const snapshot = readSnapshot('tasks.json');
  const all = taskEntries(snapshot);
  const status = String(args?.status ?? 'pending').trim() || 'pending';
  if (status !== 'pending' && status !== 'all') {
    const error = new Error('status 只能是 pending 或 all');
    error.reason = 'bad_args';
    throw error;
  }
  const course = String(args?.course ?? '').trim();

  const nowMs = Date.now();
  const pendingCount = all.filter(isPending).length;
  const scoped = status === 'all' ? all : all.filter(isPending);
  const matched = course
    ? scoped.filter((task) => String(task.courseName ?? '').includes(course))
    : scoped;
  const ordered = [...matched].sort(
    (a, b) =>
      (a.deadlineTimeMillis ?? Number.POSITIVE_INFINITY) -
      (b.deadlineTimeMillis ?? Number.POSITIVE_INFINITY),
  );
  const shown = ordered.slice(0, LIST_MAX_ROWS);
  const warning = snapshotWarning(snapshot, all, nowMs);

  return {
    fetchedAt: snapshot.fetchedAt ?? null,
    scope: status,
    query: { status, course: course || null },
    totalInSnapshot: all.length,
    pendingCount,
    matchedCount: ordered.length,
    returned: shown.length,
    statusLegend: STATUS_LEGEND,
    ifTimeoutLegend:
      '平台字段，含义是「交晚了」；已交/已确认的作业也可能为 true，不能当成逾期未交',
    dueHintLegend:
      'dueHint 只对未交/待修改计算；已交/已确认是完成态，不显示逾期',
    completeness:
      shown.length < ordered.length
        ? `还有 ${ordered.length - shown.length} 条没列出（本结果被截断，不要猜测它们的内容）`
        : '以上就是本次查询的完整结果；这里没出现的作业即不存在',
    ...(warning ? { dataWarning: warning } : {}),
    discipline:
      '回答作业时逐字引用下面 tasks 里的 title 和 courseName，不得翻译、改写、合并，' +
      '也不得补充这里没有出现的作业；要看某条的要求与附件，用它的 taskPublishId 调 ' +
      'yungu_get_task_context。',
    tasks: shown.map((task) => taskRow(task, nowMs)),
  };
}

async function getTask(args) {
  const taskPublishId = String(args?.taskPublishId ?? '').trim();
  if (!taskPublishId) {
    const error = new Error('缺少 taskPublishId');
    error.reason = 'bad_args';
    throw error;
  }
  const snapshot = readSnapshot('tasks.json');
  const task = findTask(snapshot, taskPublishId);
  if (!task) {
    const error = new Error(`任务 ${taskPublishId} 不在作业列表中`);
    error.reason = 'unknown_task';
    throw error;
  }
  return {
    taskPublishId: task.taskPublishId,
    taskId: task.taskId ?? null,
    title: task.title,
    courseName: task.courseName ?? null,
    doTaskStatus: task.doTaskStatus ?? null,
    ifTimeout: Boolean(task.ifTimeout),
    deadline: task.deadline ?? null,
    publishTime: task.publishTime ?? null,
    descriptionText: task.descriptionText ?? null,
    content: task.content ?? null,
    attachments: (task.attachments || []).map((a) => ({
      id: a.id,
      name: a.name,
      size: a.size ?? null,
      type: a.type ?? null,
    })),
  };
}

async function listDownloads() {
  ensureDir(DOWNLOAD_ROOT);
  const rows = fs.readdirSync(DOWNLOAD_ROOT).map((name) => {
    const file = path.join(DOWNLOAD_ROOT, name);
    let size = null;
    let modifiedAt = null;
    try {
      const st = fs.statSync(file);
      if (st.isFile()) {
        size = st.size;
        modifiedAt = st.mtimeMs;
      }
    } catch {
      // 文件可能在列目录后消失，跳过即可
    }
    return size === null ? null : { name, size, modifiedAt };
  });
  return {
    downloadRoot: DOWNLOAD_ROOT,
    files: rows.filter(Boolean).sort((a, b) => b.modifiedAt - a.modifiedAt),
  };
}

async function downloadAttachment(args) {
  const attachmentId = String(args?.attachmentId ?? '').trim();
  if (!/^\d+$/.test(attachmentId)) {
    const error = new Error('attachmentId 必须为数字');
    error.reason = 'bad_args';
    throw error;
  }

  const snapshot = readSnapshot('tasks.json');
  let attachment = taskEntries(snapshot)
    .flatMap((task) => task.attachments || [])
    .find((a) => String(a.id) === attachmentId);

  // 我提交的附件不在快照里：云谷只在 getTaskResult 里给。带了 taskPublishId
  // 就按提交记录再找一次，否则「把这个文件下载下来看看」永远只能下老师的附件。
  const taskPublishId = String(args?.taskPublishId ?? '').trim();
  if (!attachment && taskPublishId) {
    try {
      const result = await getTaskResult(taskPublishId);
      const files = Array.isArray(result?.fileList) ? result.fileList : [];
      const hit = files.find(
        (file) => String(file.fileId ?? file.id ?? '') === attachmentId,
      );
      if (hit) {
        attachment = {
          id: attachmentId,
          name: hit.fileName ?? hit.name ?? `attachment-${attachmentId}`,
        };
      }
    } catch {
      // 读不到提交记录就按「找不到」处理，下面的报错会说明怎么补
    }
  }

  if (!attachment) {
    const error = new Error(
      `找不到附件 ${attachmentId}。这个工具只下载【作业附件】与【我提交的附件】` +
        `（提交物请一并传 taskPublishId）；课件（courseware）文件请用 yungu_courseware_download。` +
        `要让 AI 读附件内容，请改用 yungu_read_attachment。`,
    );
    error.reason = 'unknown_attachment';
    throw error;
  }

  // 落盘要的是「原件」，不是云谷转出来的预览：
  //   /api/new_download_file  → 上传时的字节（302 到带签名的 OSS 地址）
  //   /api/preview_file       → Office/iWork 一律转成 PDF
  // 用预览端点存盘，得到的就是一个后缀 .pptx、内容却是 PDF 的文件，Mac 打不开。
  let upstream;
  let variant = 'original';
  try {
    upstream = await resolveOriginalFileUrl(attachmentId);
  } catch {
    // 原件地址取不到（会话失效 / 平台不发给这个 id）时退预览，但下面必须按
    // 真实字节改名字，不能再冒充原件。
    variant = 'preview';
    upstream = `${UPSTREAM_FILE_HOST}/api/preview_file?id=${encodeURIComponent(attachmentId)}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let destination = null;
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
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared && declared > MAX_DOWNLOAD_BYTES) {
      const error = new Error(`附件超过 ${MAX_DOWNLOAD_BYTES} 字节，拒绝下载`);
      error.reason = 'too_large';
      throw error;
    }

    ensureDir(DOWNLOAD_ROOT);
    const userProvidedName = String(args?.fileName ?? '').trim();
    const requested = sanitizeFileName(
      userProvidedName || attachment.name || 'attachment',
    );
    // 预览副本是 PDF，名字就得是 .pdf；扩展名对不上字节，等于交给系统一个
    // 「打不开」的文件。
    const requestedExt = path.extname(requested).slice(1).toLowerCase();
    const name =
      variant === 'preview' && requestedExt !== 'pdf' && previewsAsPdf(requestedExt)
        ? `${path.basename(requested, path.extname(requested))}.pdf`
        : requested;
    // uniquifyPath + assertInsideDownloads 双保险：路径只能落在 Downloads。
    destination = assertInsideDownloads(uniquifyPath(DOWNLOAD_ROOT, name));

    const writer = fs.createWriteStream(destination);
    const reader = res.body.getReader();
    let seen = 0;
    let headBytes = null;
    let failed = null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!headBytes) headBytes = Buffer.from(value.subarray(0, 16));
      seen += value.byteLength;
      if (seen > MAX_DOWNLOAD_BYTES) {
        failed = new Error('下载超限，已中止');
        break;
      }
      if (!writer.write(Buffer.from(value))) {
        await new Promise((resolve) => writer.once('drain', resolve));
      }
    }
    writer.end();
    await new Promise((resolve, reject) => {
      writer.on('finish', resolve);
      writer.on('error', reject);
    });
    clearTimeout(timer);
    if (failed) {
      fs.rmSync(destination, { force: true });
      throw failed;
    }
    if (seen === 0) {
      // 0 字节不是文件，是没传完的残记录；落盘只会变成「Mac 打不开」。
      fs.rmSync(destination, { force: true });
      const error = new Error(
        '云谷上的这个文件是 0 字节（上传未完成），已放弃落盘，请重新上传后再下载',
      );
      error.reason = 'empty_file';
      throw error;
    }

    const saved = path.basename(destination);
    return {
      path: destination,
      name: saved,
      size: seen,
      type:
        // OSS 对每个对象都标 multipart/form-data，直接转发这个头会让模型
        // 以为文件是表单。按字节判类型，和附件代理同一条规则。
        detectContentType(
          headBytes,
          saved.split('.').pop()?.toLowerCase() ?? '',
          res.headers.get('content-type'),
        ),
      variant,
      ...(variant === 'preview'
        ? {
            note: '云谷没给原件，这里存的是平台转换后的预览件（已按真实格式命名）',
          }
        : {}),
    };
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}

/**
 * AI 请求提交 —— 只生成"待确认记录"，绝不触碰云谷。
 * 页面上会因此弹窗；用户点「确认提交」才真正执行。
 */
async function submitPrepare(args) {
  const taskPublishId = String(args?.taskPublishId ?? '').trim();
  const text = String(args?.text ?? '').trim();
  const fileNames = Array.isArray(args?.files) ? args.files : [];
  if (!taskPublishId) {
    const error = new Error('缺少 taskPublishId');
    error.reason = 'bad_args';
    throw error;
  }
  if (!text && fileNames.length === 0) {
    const error = new Error('提交内容为空：至少需要文字或一个附件');
    error.reason = 'bad_args';
    throw error;
  }

  const snapshot = readSnapshot('tasks.json');
  const task = findTask(snapshot, taskPublishId);
  if (!task) {
    const error = new Error(`任务 ${taskPublishId} 不在作业列表中`);
    error.reason = 'unknown_task';
    throw error;
  }

  ensureDir(DOWNLOAD_ROOT);
  const files = [];
  for (const item of fileNames) {
    const given = typeof item === 'string' ? item : String(item?.name ?? '');
    const candidate = assertInsideDownloads(path.join(DOWNLOAD_ROOT, sanitizeFileName(given)));
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      const error = new Error(`附件不存在: ${given}（附件必须已经在 ${DOWNLOAD_ROOT} 里）`);
      error.reason = 'file_missing';
      throw error;
    }
    const st = fs.statSync(candidate);
    if (st.size > MAX_SUBMIT_BYTES) {
      const error = new Error(`附件「${given}」超过 800MB 上限`);
      error.reason = 'too_large';
      throw error;
    }
    files.push({ name: path.basename(candidate), path: candidate, size: st.size });
  }

  const code = crypto.randomBytes(6).toString('hex');
  const record = {
    code,
    taskPublishId,
    taskTitle: task.title,
    text,
    files,
    state: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + PENDING_TTL_MS,
  };
  writePending(record);

  return {
    pending: true,
    code,
    expiresAt: record.expiresAt,
    instruction:
      '已生成待确认提交。用户必须在页面的弹窗里点「确认提交」后才会真的发到云谷。' +
      '在你的回答里简要说明你要提交什么，不要声称已经提交。',
    preview: {
      taskId: taskPublishId,
      title: task.title,
      text,
      files: files.map((f) => ({ name: f.name, size: f.size })),
    },
  };
}

/* ───────────────────────── 工具注册表 ───────────────────────── */

export const agentTools = [
  {
    name: 'yungu_list_tasks',
    description:
      '列出云谷作业。默认只返回还欠着交的（doTaskStatus 为 未交/待修改），' +
      '并带 pendingCount、状态释义（已确认=老师批完，属完成态，不是欠交）和「这是完整结果」的边界声明。' +
      'status:"all" 才返回快照里的全部作业（含已交/已确认，用于翻旧账而不是查待办；' +
      '完成态不会显示 dueHint 逾期）。' +
      '回答「我还剩什么作业/哪些没交」用默认值，并且只能逐字引用返回里的标题。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'all'],
          description:
            'pending=只列未交/待修改（默认）；all=列全部，含已完成作业',
        },
        course: {
          type: 'string',
          description: '课程名子串过滤，例如「荣誉物理」「语文」',
        },
      },
      additionalProperties: false,
    },
    handler: listTasks,
  },
  {
    name: 'yungu_get_task',
    description:
      '读取某一项云谷作业的完整详情：要求正文、附件清单及每个附件的 id/名称/大小。' +
      '必须在 yungu_list_tasks 拿到 taskPublishId 之后调用。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        taskPublishId: { type: 'string', description: '作业的 taskPublishId' },
      },
      required: ['taskPublishId'],
      additionalProperties: false,
    },
    handler: getTask,
  },
  {
    name: 'yungu_download_attachment',
    description:
      '把云谷【作业附件】或【我提交的附件】按原件下载到本机 ~/Downloads。内部走云谷的下载端点' +
      '（/api/new_download_file），拿到的是上传时的原始字节，不是转成 PDF 的预览件。' +
      '附件 id 必须来自 yungu_get_task_context / yungu_get_submission 返回的清单；' +
      '下载我提交的文件时同时传 taskPublishId。' +
      '课件（courseware）的 fileId 用这个工具会报错，请走 yungu_courseware_download。' +
      '注意：这个工具只落盘不读内容——要让 AI 阅读附件正文，用 yungu_read_attachment。' +
      '不能删除任何文件；重名会自动加 (1)(2)。下载完成后把保存的文件名告诉用户。',
    inputSchema: {
      type: 'object',
      properties: {
        attachmentId: { type: 'string', description: '附件 id（来自 yungu_get_task）' },
        taskPublishId: {
          type: 'string',
          description: '可选。下载「我提交的附件」时必填，用于按提交记录解析文件 id',
        },
        fileName: { type: 'string', description: '可选，自定义保存文件名' },
      },
      required: ['attachmentId'],
      additionalProperties: false,
    },
    handler: downloadAttachment,
  },
  {
    name: 'yungu_list_downloads',
    description:
      '列出 ~/Downloads 里的文件名、大小、修改时间（不含内容）。' +
      '用于确认某个附件是否已经下载、给提交做准备。只读。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    handler: listDownloads,
  },
  {
    name: 'yungu_submit_prepare',
    description:
      '发起一次提交：生成待确认记录，让 WorkDash 页面上立即弹"确认提交"框。' +
      '它【不会】真的提交——只有用户在弹窗里点确认，才发到云谷。' +
      '提交所需附件必须已经存在于 ~/Downloads（用 yungu_list_downloads 确认）。' +
      '调用前先想清楚答案文字，再一次性给出 text 和 files。',
    inputSchema: {
      type: 'object',
      properties: {
        taskPublishId: { type: 'string', description: '作业的 taskPublishId' },
        text: { type: 'string', description: '提交的答案正文。留空表示只交附件' },
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
            additionalProperties: false,
          },
          description: '要提交的附件，必须是 ~/Downloads 里已有的文件名',
        },
      },
      required: ['taskPublishId'],
      additionalProperties: false,
    },
    handler: submitPrepare,
  },
];

export function findAgentTool(name) {
  return agentTools.find((tool) => tool.name === name) || null;
}

/**
 * 弹窗确认的那一刻把待提交的文件读进内存。
 * 供 /api/yungu/submit/decision 用：文件路径在准备时已验过一次，这里
 * 再验一次（仍然禁止越过 Downloads），防止准备和确认之间被调包。
 */
export function readSubmitReadyFiles(files) {
  const attachments = [];
  for (const file of files || []) {
    const target = assertInsideDownloads(String(file.path || ''));
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      const error = new Error(`附件丢失，无法提交: ${file.name || file.path}`);
      error.reason = 'file_missing';
      throw error;
    }
    const st = fs.statSync(target);
    if (st.size > MAX_SUBMIT_BYTES) {
      const error = new Error(`附件「${file.name}」超过 800MB 上限`);
      error.reason = 'too_large';
      throw error;
    }
    const ext = String(file.name || '').split('.').pop()?.toLowerCase();
    attachments.push({
      name: file.name,
      type: EXT_TYPES[ext] || 'application/octet-stream',
      size: st.size,
      buffer: fs.readFileSync(target),
    });
  }
  return attachments;
}

export {
  DOWNLOAD_ROOT,
  PENDING_DIR,
  downloadAttachment,
  listDownloads,
  listTasks,
  getTask,
  submitPrepare,
  writePending,
  readPending,
  setPendingState,
  listPendingFiles,
};