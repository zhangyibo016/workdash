/**
 * lib/fetch/sources/yungu.js — capture Yungu class assignments (课堂作业) as notes,
 * one page per assignment, filed under its subject.
 *
 * Shape: `yungu/<学科>/<作业名>-<taskPublishId>.md`, holding the brief, the
 * teacher's attachments and the student's own submitted files. The last of those
 * is not in the snapshot: Yungu only returns what *you* uploaded from
 * `GET /api/getTaskResult?taskId=<taskPublishId>` — the same call the platform's
 * own submit form uses to refill a submission (see
 * app/api/yungu/task/[taskPublishId]/submission/route.js) — so this source reads
 * it per assignment instead of pretending the snapshot knows it.
 *
 * Files land in `yungu/<学科>/media/<fileId>-<name>` and are linked relatively,
 * so the Files panel and Obsidian both open them, the brain keeps the human name
 * as text, and the Yungu file id — the only stable handle — leads the name, so a
 * renamed upload still dedupes. `type: "link"` attachments stay links, and a
 * lecture video is left as a link rather than filling the vault with streaming
 * media — but a submitted `.py` or `.pages` is kept, because that file *is* the
 * homework; the byte caps, not an extension allowlist, are what bound the disk.
 *
 * Cost is bounded on purpose, because 自动抓取 runs this unattended against the
 * snapshot the container's collector refreshes every ten minutes. An assignment
 * whose `modifiedTime` and status are unchanged since the last capture is skipped
 * outright — no write, no download, no submission lookup — so a steady state costs
 * one directory read. See planTasks().
 *
 * Task vocabulary (title / courseName / doTaskStatus / deadlineTimeMillis /
 * taskDescription / attachments) and the status wording come from the production
 * consumers — lib/yungu/taskStatus.js in particular, whose header warns that 未交
 * mixed with 已逾期 is the difference between "one thing due" and "48 things due".
 */

import path from 'node:path';
import { open, readdir } from 'node:fs/promises';
import matter from 'gray-matter';
import { listMarkdownFiles, readNote, resolveVaultPath } from '@/lib/vault';
import { htmlToMarkdown } from '../html-to-markdown.js';
import { CaptureError } from '../errors.js';
import { clip, joinParts, shanghaiLabel } from '../render.js';
import { captureLimits } from '../settings.js';
import {
  descriptionToText,
  readSnapshot,
  taskEntries,
} from '@/lib/yungu/snapshots.js';
import taskStatus from '@/lib/yungu/taskStatus.js';
import { getTaskResult, resolveOriginalFileUrl } from '@/lib/yungu/client.js';
import { previewsAsPdf } from '@/lib/hermes/attachmentTypes.js';
import { runCollectorOnce } from '@/lib/yungu/runCollector.js';
import { downloadFile, isStorableFileType, mediaHash } from './media.js';

// How many assignments one click (or one automatic cycle) may touch. Files have
// no count or total cap of their own — the unchanged-skip is what keeps an
// unattended run cheap, and each file is bounded by MAX_FILE_BYTES below.
const MAX_TASKS_DEFAULT = 20;
const MAX_TASKS_CEILING = 120;
// Deliberately not the console's 网页抓取上限 (2 MB default): a lecture PDF is
// routinely 5-10 MB, and silently skipping every document would make the note
// useless.
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_REQUIREMENT_CHARS = 6000;

export const meta = {
  id: 'yungu',
  label: '云谷课堂作业',
  hint: '每条作业一页，按学科分文件夹：要求、附件、我提交的文件都存进 vault',
  dir: 'yungu',
  slow: true,
  auto: true,
  fields: [
    {
      name: 'scope',
      label: '范围',
      type: 'select',
      options: [
        { value: 'all', label: '全部作业（含已交 / 已确认）' },
        { value: 'pending', label: '只抓欠交的（未交 / 待修改）' },
      ],
    },
    {
      name: 'fresh',
      label: '数据新鲜度',
      type: 'select',
      options: [
        { value: 'no', label: '用现有快照（快，采集器每 10 分钟刷新）' },
        { value: 'yes', label: '先跑一次采集器再抓（要登录会话）' },
      ],
    },
    {
      name: 'course',
      label: '学科过滤',
      type: 'text',
      placeholder: '选填，学科名包含该词才保留，例如「语文」',
    },
    {
      name: 'limit',
      label: '本次最多几条作业',
      type: 'number',
      placeholder: String(MAX_TASKS_DEFAULT),
    },
  ],
};

const FILE_HOST = 'https://task.yungu.org';

/**
 * Set CAPTURE_ALLOW_DOWNLOADS=0 to write every note without fetching bytes: each
 * page then says out loud which files were left as links. Tests and dry runs use
 * it, and it is the same shape as the snapshot directory's env override.
 */
function downloadsAllowed() {
  return process.env.CAPTURE_ALLOW_DOWNLOADS !== '0';
}

function previewUrl(fileId) {
  return `${FILE_HOST}/api/preview_file?id=${encodeURIComponent(String(fileId))}`;
}

function isPendingStatus(task) {
  const status = task?.doTaskStatus;
  return status === '未交' || status === '待修改';
}

/** `-` separated, link-safe, still readable in the panel's file list. */
function cleanName(value, maxLength) {
  return String(value || '')
    .replace(/[\\/:*?"<>|()[\]#%{}]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/[-.\s]+$/g, '')
    .trim();
}

/**
 * Yungu returns a submission's `fileUrl` as a path (`/api/preview_file?id=…`),
 * while the collector stores a teacher attachment as an absolute URL. Fetching
 * the bare path throws "invalid URL", which reads as a dead file — so resolve it
 * against the file host, and prefer rebuilding it from the id, which is the one
 * handle that is known to work for both kinds.
 */
export function resolveFileUrl(rawUrl, fileId) {
  const url = String(rawUrl || '');
  if (fileId && (!url || url.startsWith('/'))) return previewUrl(fileId);
  if (url.startsWith('/')) return `${FILE_HOST}${url}`;
  return url;
}

/**
 * 学科 is the organising principle here, so a missing course name still needs a
 * folder rather than a void: `未分类` keeps the page findable. `其他` is left alone,
 * because that is the platform's own label and not a missing value.
 */
export function subjectFolderOf(task) {
  return `${meta.dir}/${cleanName(task?.courseName, 40) || '未分类'}`;
}

export function noteFileName(task) {
  const title = cleanName(task?.title, 48) || '未命名作业';
  const id = String(task?.taskPublishId ?? '').replace(/[^0-9A-Za-z_-]/g, '');
  return `${title}${id ? `-${id}` : ''}.md`;
}

function humanSize(value) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Extension we can judge before downloading: the file name, then the type field. */
function knownExtension(item) {
  const fromName = path.extname(String(item?.name || '')).toLowerCase();
  if (fromName && fromName.length <= 6) return fromName;
  const type = String(item?.type || '').toLowerCase();
  if (!type || type === 'link') return '';
  return type.startsWith('.') ? type : `.${type}`;
}

/**
 * Push a teacher's own headings two levels down. Without this an `<h3>要求</h3>`
 * inside the brief renders as `### 要求` — a sibling of the note's own sections,
 * so the page reads as if the assignment had a second task attached to it.
 */
function demoteHeadings(markdown) {
  return markdown.replace(/^(#{1,4})[ \t]/gm, (match, hashes) => {
    return `${'#'.repeat(Math.min(6, hashes.length + 2))} `;
  });
}

/**
 * The brief as Markdown, plus every remote `<img>` it contains, offered for
 * download. For 云谷 a picture often *is* the requirement (a worksheet scan), so
 * a note that kept only the URL would lose the assignment.
 */
export function requirementParts(html) {
  const source = String(html || '');
  const markdown =
    demoteHeadings(
      clip(
        htmlToMarkdown(source) || descriptionToText(source),
        MAX_REQUIREMENT_CHARS,
      ),
    ) || '（无文字要求）';

  const images = [];
  const pattern = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
  let match;
  while ((match = pattern.exec(markdown)) !== null) {
    images.push({ alt: match[1], url: match[2] });
  }
  return { markdown, images };
}

/**
 * Everything the network step needs, decided without touching the network: the
 * page path, and whether this assignment changed since it was last captured.
 *
 * An unchanged page is skipped whole. That is what makes it safe to leave 自动抓取
 * on against a ten-minute snapshot, and it also protects the note: the submission
 * list is only as good as the lookup we would have skipped, so rewriting a settled
 * page for no reason could only ever lose information.
 */
export function planTasks(tasks, existing) {
  return tasks.map((task) => {
    const id = String(task?.taskPublishId ?? '');
    const record = existing.get(id);
    const statusLabel = taskStatus(task).label;
    const unchanged = Boolean(
      record &&
      record.modified === String(task?.modifiedTime || '') &&
      record.status === statusLabel &&
      !record.unresolved,
    );
    return {
      task,
      id,
      subjectDir: subjectFolderOf(task),
      relativePath: `${subjectFolderOf(task)}/${noteFileName(task)}`,
      statusLabel,
      unchanged,
      previous: record || null,
    };
  });
}

/**
 * One flat file list per assignment: the teacher's attachments, the pictures in
 * the brief, and what the student submitted. `kind` only decides where the link
 * is rendered; the download rules are shared.
 */
export function fileItems(plan, submission, requirement) {
  const items = [];

  for (const attachment of plan.task?.attachments || []) {
    const url = String(attachment?.url || '');
    const type = String(attachment?.type || '');
    const isLink = type.toLowerCase() === 'link' || (!attachment?.id && !!url);
    items.push({
      kind: 'attachment',
      name: String(attachment?.name || '未命名附件'),
      fileId: attachment?.id ? String(attachment.id) : '',
      type,
      size: attachment?.size ? String(attachment.size) : '',
      url: isLink ? url : resolveFileUrl(url, attachment?.id),
      isLink,
    });
  }

  for (const image of requirement?.images || []) {
    items.push({
      kind: 'inline',
      // There is no Yungu file id for these, so the URL is the identity and the
      // hash of it leads the file name.
      name: path.posix.basename(new URL(image.url).pathname) || 'image',
      fileId: mediaHash(image.url),
      url: image.url,
      alt: image.alt,
      isLink: false,
    });
  }

  for (const file of submission?.files || []) {
    const url = String(file?.url || '');
    items.push({
      kind: 'submission',
      name: String(file?.name || '未命名文件'),
      fileId: file?.id ? String(file.id) : '',
      size: humanSize(file?.size),
      url: resolveFileUrl(url, file?.id),
      isLink: !file?.id,
    });
  }

  return items;
}

/** Pages already in the vault, keyed by Yungu task id, for the change check. */
export async function existingNotes(dir) {
  const index = new Map();
  for (const relativePath of await listMarkdownFiles(dir)) {
    let raw;
    try {
      raw = await readNote(relativePath);
    } catch {
      continue; // vanished between listing and reading
    }
    const parsed = matter(raw);
    const data = parsed?.data || {};
    if (data.Source !== 'yungu') continue;
    const id = String(data['Task-Id'] ?? '');
    if (!id) continue;
    index.set(id, {
      relativePath,
      modified: String(data.Modified || ''),
      status: String(data.Status || ''),
      // Only a *transient* gap makes a page worth revisiting: a download that
      // failed, or one that waited behind the old per-run byte budget (pages
      // written before that budget existed still carry 「名额已满」 and heal
      // themselves here). A policy skip (「不存进 vault」) is not transient — it
      // would say the same thing forever, so counting it here would re-capture
      // any assignment that merely has a lecture video attached, every thirty
      // minutes, forever. When the policy changes the operator clicks the
      // console, and a hand click re-runs everything (see capture's `auto`).
      unresolved: (String(parsed.content).match(/下载失败|名额已满/g) || [])
        .length,
    });
  }
  return index;
}

/** `<fileId>-` prefix match, so a file stored under another extension is reused. */
function storedFor(files, fileId) {
  const stem = `${fileId}-`;
  for (const name of files) {
    if (name.startsWith(stem)) return name;
  }
  return '';
}

/**
 * 名字说是文档、字节其实是 PDF：旧版本用 preview_file 落盘留下的错配
 * （`.pptx` 里装的是转换后的 PDF）。这种副本在面板/Obsidian 里打开就是
 * 「格式无效」，所以不能当成「已下载」复用。
 */
async function storedLooksRenamed(file) {
  const extension = path.extname(file).slice(1).toLowerCase();
  if (extension === 'pdf' || !previewsAsPdf(extension)) return false;
  let handle = null;
  try {
    handle = await open(file, 'r');
    const head = Buffer.alloc(5);
    await handle.read(head, 0, 5, 0);
    return head.toString('latin1') === '%PDF-';
  } catch {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/**
 * Fetch what this capture has not already got. Order matters: the teacher's
 * attachments and the student's own files come before the brief's pictures, since
 * a note missing its submission is the failure that actually matters.
 */
async function fetchItems(items, { subjectDir, mediaFiles, limits }) {
  for (const item of items) {
    if (item.isLink) continue; // an 外链 has no file to keep
    if (!item.fileId) {
      item.note = '没有文件 ID，只能留链接';
      continue;
    }

    const hit = storedFor(mediaFiles, item.fileId);
    if (hit && !(await storedLooksRenamed(path.join(subjectDir, 'media', hit)))) {
      item.relPath = `media/${hit}`;
      item.reused = true;
      continue;
    }
    // 名字和字节对不上：下面重新取原件并覆盖同名文件，让 vault 里这一份
    // 变成真正能打开的原件。重取失败时退回复用旧文件，至少链接不断。
    const repair = Boolean(hit);

    const extension = knownExtension(item);
    if (extension && !isStorableFileType(extension)) {
      item.note = `${extension} 不存进 vault，只留链接`;
      continue;
    }
    if (!downloadsAllowed()) {
      item.note = '本次未下载（CAPTURE_ALLOW_DOWNLOADS=0）';
      continue;
    }
    if (!item.url) {
      item.note = '没有可下载的地址';
      continue;
    }

    try {
      // 落进 vault 的必须是「原件」：/api/new_download_file（302 到签名地址）。
      // item.url 指向的是 /api/preview_file，Office/iWork 会被转成 PDF，用它
      // 落盘就会留下一个后缀 .pptx、内容是 PDF 的文件——面板和本机一打开就是
      // 「格式无效 / 无法打开」。
      let url = item.url;
      let name = item.name;
      try {
        url = await resolveOriginalFileUrl(item.fileId);
      } catch {
        // 原件地址取不到才退回预览副本，并且按真实字节改名：转成 PDF 的格式
        // 就不能继续叫 .pptx。
        const ext = path.extname(item.name).slice(1).toLowerCase();
        if (previewsAsPdf(ext)) {
          name = `${item.name.slice(0, -ext.length - 1)}.pdf`;
        }
      }
      const stored = await downloadFile({
        dir: subjectDir,
        fileId: item.fileId,
        name,
        url,
        // The console's 抓取上限 can raise this but never lower it below what a
        // real document needs, because its default is tuned for web pages.
        maxBytes: Math.max(limits.fetchMaxBytes, MAX_FILE_BYTES),
        timeoutMs: limits.fetchTimeoutMs,
        replace: repair,
      });
      item.relPath = stored.relPath.slice(`${subjectDir}/`.length);
      mediaFiles.add(path.basename(stored.relPath));
    } catch (error) {
      if (repair && hit) {
        // 重取失败不把已有链接弄丢：还是用旧文件，只是不声称这次修好了。
        item.relPath = `media/${hit}`;
        item.reused = true;
        continue;
      }
      item.note = `下载失败：${error?.message || error}`;
    }
  }
}

function submissionSummary(submission) {
  if (!submission) return '- 平台提交记录：这次没查';
  if (submission.error) return `- 平台提交记录：读不到（${submission.error}）`;
  if (!submission.files?.length) {
    return submission.submitted
      ? '- 平台提交记录：有提交，但平台没有返回文件'
      : '- 平台提交记录：还没有交';
  }
  const when = submission.modifiedTime
    ? `｜提交时间 ${submission.modifiedTime}`
    : '';
  return `- 平台提交记录：${submission.files.length} 个文件${when}`;
}

/**
 * The one page for one assignment. `items` arrive already resolved: an entry with
 * `relPath` became a vault link, one with `note` says why it did not.
 */
export function renderNote(
  plan,
  { submission, items, requirement, snapshot, capturedAt },
) {
  const task = plan.task;
  const subject = cleanName(task?.courseName, 40) || '未分类';
  const title = `云谷 · ${subject} · ${task?.title || '(无标题)'}`;

  const deadlineMs = Number(task?.deadlineTimeMillis || 0);
  const deadline = joinParts(
    [
      task?.deadline ? String(task.deadline) : '',
      deadlineMs ? `（${shanghaiLabel(deadlineMs)}）` : '',
    ],
    '',
  );

  const byline = [
    `- 学科：${task?.courseName || '未知'}`,
    `- 状态：${plan.statusLabel}（平台原文：${task?.doTaskStatus || '未知'}）`,
    deadline ? `- 截止：${deadline}` : '',
    task?.publishTime ? `- 布置：${task.publishTime}` : '',
    task?.modifiedTime ? `- 最后修改：${task.modifiedTime}` : '',
    task?.expectFinishTime ? `- 预计用时：${task.expectFinishTime} 分钟` : '',
    plan.id
      ? `- 作业 ID：\`${plan.id}\`｜在工作台打开：/yungu/task/${plan.id}`
      : '',
    `- 快照采集于：${shanghaiLabel(snapshot?.fetchedAt) || '未知'}`,
  ]
    .filter(Boolean)
    .join('\n');

  // Swap the brief's remote pictures for their stored paths.
  let requirementMarkdown = requirement.markdown;
  for (const item of items.filter((entry) => entry.kind === 'inline')) {
    const escaped = item.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`!\\[[^\\]]*\\]\\(${escaped}\\)`, 'g');
    const label = item.alt || '要求图片';
    requirementMarkdown = requirementMarkdown.replace(
      pattern,
      item.relPath
        ? `![${label}](${item.relPath})`
        : `![${label}](${item.url})（${item.note || '未存入 vault'}）`,
    );
  }

  const rowsOf = (kind) =>
    items
      .filter((item) => item.kind === kind)
      .map((item) => {
        const size = item.size ? `｜${item.size}` : '';
        if (item.relPath) return `- [${item.name}](${item.relPath})${size}`;
        if (item.isLink)
          return `- ${item.name}（外链：${item.url || '无地址'}）`;
        return `- ${item.name}（${item.note || '未存入 vault'}${
          item.url ? `｜原地址 ${item.url}` : ''
        }）`;
      });

  const attachmentRows = rowsOf('attachment');
  const submissionRows = rowsOf('submission');
  const storedCount = items.filter((item) => item.relPath).length;

  const frontmatter = {
    type: 'source',
    title,
    Source: 'yungu',
    Subject: task?.courseName || '未分类',
    'Task-Id': plan.id || null,
    'Task-Internal-Id': task?.taskId ?? null,
    'Course-Id': task?.courseId ?? null,
    Status: plan.statusLabel,
    'Raw-Status': task?.doTaskStatus || null,
    Deadline: deadline || null,
    Published: task?.publishTime || null,
    Modified: String(task?.modifiedTime || '') || null,
    Attachments: attachmentRows.length,
    'Submission-Files': submissionRows.length,
    Submitted: submission?.submitted ? 'yes' : 'no',
    Files: storedCount,
    SnapshotAt: snapshot?.fetchedAt || null,
    Captured: capturedAt.toISOString(),
    tags: ['yungu', cleanName(task?.courseName, 24) || '未分类'],
  };

  const body = [
    `# ${title}`,
    '',
    byline,
    '',
    `## 作业要求`,
    '',
    requirementMarkdown,
    '',
    `## 附件`,
    '',
    attachmentRows.length ? attachmentRows.join('\n') : '- 这条作业没有附件',
    '',
    `## 我的提交`,
    '',
    submissionSummary(submission),
    ...(submissionRows.length ? submissionRows : []),
  ].join('\n');

  return {
    title,
    // The subject folder is the note's own directory, so lib/fetch/paths.js will
    // honour the declared relativePath and rewrite this exact file next time.
    dir: plan.subjectDir,
    source: meta.id,
    relativePath: plan.relativePath,
    frontmatter,
    body,
  };
}

async function loadSnapshot({ refresh }) {
  const wantFresh = String(refresh || 'no') === 'yes';
  if (wantFresh) {
    const result = await runCollectorOnce();
    if (result.error === 'collector_missing') {
      throw new CaptureError(
        '云谷采集器不可用（collector_missing），检查服务是否部署',
        { status: 500 },
      );
    }
    if (result.error === 'busy') {
      throw new CaptureError('云谷采集器正在跑，稍等几秒再抓一次', {
        status: 409,
      });
    }
    if (!result.ok) {
      throw new CaptureError(
        `云谷采集失败：${result.message || result.detail || '未知原因'}（会话过期时需在主机更新 ~/.yungu/session.json）`,
        { status: 502 },
      );
    }
  }
  return readSnapshot('tasks.json');
}

/**
 * The student's own submission for one assignment. The snapshot does not carry it
 * and there is no batch endpoint, so the change check in planTasks() is what keeps
 * this to a handful of calls per cycle instead of one per assignment.
 */
async function readSubmission(taskPublishId) {
  if (!taskPublishId) return null;
  try {
    const result = await getTaskResult(taskPublishId);
    const files = Array.isArray(result?.fileList) ? result.fileList : [];
    return {
      submitted: Boolean(result?.id) || files.length > 0,
      modifiedTime: result?.modifiedTime || null,
      files: files.map((file) => ({
        id: file.fileId ?? file.id ?? null,
        name: file.fileName ?? file.name ?? '未命名文件',
        size: file.fileSize ?? file.size ?? null,
        url: file.fileUrl ?? file.url ?? null,
      })),
    };
  } catch (error) {
    return {
      submitted: false,
      files: [],
      // Usually the session file missing or expired: say which, because the note
      // is where this will be read.
      error: error?.message || '读取提交记录失败',
    };
  }
}

/**
 * `auto: true` (what the scheduler sends) keeps the cheap steady state by skipping
 * assignments that have not moved. A hand click in the console does not skip
 * anything, because that is how someone re-runs a page after raising the size cap
 * or plugging in the 云谷 session — the file dedupe still stops it re-downloading.
 */
export async function capture({ scope, fresh, course, limit, auto } = {}) {
  const snapshot = await loadSnapshot({ refresh: fresh });
  const all = taskEntries(snapshot);

  if (all.length === 0) {
    throw new CaptureError(
      '云谷作业快照是空的（yungu-data/tasks.json）。先在范围里选「先跑一次采集器」，或在主机更新 ~/.yungu/session.json 后重试',
      { status: 404 },
    );
  }

  const wantPending = String(scope || 'all') === 'pending';
  const courseFilter = String(course || '').trim();
  const wanted = Math.min(
    Math.max(Number(limit) || MAX_TASKS_DEFAULT, 1),
    MAX_TASKS_CEILING,
  );

  const matched = all
    .filter((task) => (wantPending ? isPendingStatus(task) : true))
    .filter((task) =>
      courseFilter
        ? String(task?.courseName || '').includes(courseFilter)
        : true,
    )
    // 欠交的 first, then most recently touched: a 20-assignment budget should
    // spend itself on what changed rather than on last September's confirmed work.
    .sort((a, b) => {
      const pending =
        (isPendingStatus(a) ? 0 : 1) - (isPendingStatus(b) ? 0 : 1);
      if (pending !== 0) return pending;
      return String(b?.modifiedTime || '').localeCompare(
        String(a?.modifiedTime || ''),
      );
    });

  if (matched.length === 0) {
    throw new CaptureError(
      courseFilter
        ? `没有匹配「${courseFilter}」的作业`
        : '现在没有欠交的作业（想连已交的一起存档，把范围改成「全部作业」）',
      { status: 404 },
    );
  }

  const existing = await existingNotes(meta.dir);
  const changed = planTasks(matched, existing).filter(
    (plan) => auto !== true || !plan.unchanged,
  );

  if (changed.length === 0) {
    // Not an error worth an alarm: 自动抓取 would otherwise log 失败 every single
    // cycle on a quiet week. The console shows it as what it is — nothing changed.
    throw new CaptureError(
      `云谷这 ${matched.length} 条作业和上次抓取一模一样，没写新页`,
      { status: 404, noop: true },
    );
  }

  const limits = await captureLimits();
  const mediaCache = new Map();
  const capturedAt = new Date();
  const notes = [];

  for (const plan of changed.slice(0, wanted)) {
    if (!mediaCache.has(plan.subjectDir)) {
      // One listing per subject: the dedupe check has to know what is already on
      // disk without a stat per attachment. Resolved because the vault is not the
      // process's working directory.
      try {
        mediaCache.set(
          plan.subjectDir,
          new Set(await readdir(resolveVaultPath(plan.subjectDir))),
        );
      } catch {
        mediaCache.set(plan.subjectDir, new Set());
      }
    }

    const requirement = requirementParts(plan.task?.taskDescription);
    // A dry run means no network at all: the submission list is a live call, so
    // the page says it was not looked up rather than implying nothing was filed.
    const submission = downloadsAllowed()
      ? await readSubmission(plan.id)
      : null;
    const items = fileItems(plan, submission, requirement);
    await fetchItems(items, {
      subjectDir: plan.subjectDir,
      mediaFiles: mediaCache.get(plan.subjectDir),
      limits,
    });

    notes.push(
      renderNote(plan, {
        submission,
        items,
        requirement,
        snapshot,
        capturedAt,
      }),
    );
  }

  return notes;
}
