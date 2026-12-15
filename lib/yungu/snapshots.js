import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 采集器写、app 读的快照目录。容器里 HOME=/home/nextjs，所以默认值就是挂载点。
// env 覆盖只留给测试用临时目录，与 YUNGU_DOWNLOAD_ROOT / YUNGU_PENDING_DIR 同规格。
const DATA_DIR =
  process.env.YUNGU_DATA_DIR || path.join(os.homedir(), 'yungu-data');

export function readSnapshot(name) {
  const file = path.join(DATA_DIR, name);
  if (!fs.existsSync(file)) {
    return { source: null, fetchedAt: null, ok: false, data: null };
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { source: name, fetchedAt: null, ok: false, data: null };
  }
}

export function readStatus() {
  return readSnapshot('status.json');
}

/**
 * Atomic snapshot write, mirroring the collector's own writer (same
 * `*.pid.tmp` + rename dance). Routes that mutate a snapshot — the message
 * read route deleting rows — go through this so a crash mid-write can never
 * leave a truncated JSON file behind for the next reader.
 */
export function writeSnapshot(name, value) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const target = path.join(DATA_DIR, name);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

// 云谷 doTaskStatus 的四种平台原文里，只有这两种算「还欠着交」。
// 「已确认」是老师批阅完成，属完成态（见 lib/yungu/taskStatus.js 的四分类注释）；
// 把它们混为一谈会凭空造出几十条不存在的待办，所以释义跟着数据一起给 agent。
export const PENDING_STATES = ['未交', '待修改'];
const SETTLED_STATES = ['已交', '已确认'];

export const STATUS_LEGEND = {
  未交: '还没提交——真正欠交的作业',
  待修改: '老师打回，需要改完重新提交——也算欠交',
  已交: '已提交，完成态',
  已确认: '老师已确认/批阅，完成态，不是欠交',
};

export function isSettled(task) {
  return SETTLED_STATES.includes(task?.doTaskStatus);
}

export function isPending(task) {
  return PENDING_STATES.includes(task?.doTaskStatus);
}

/**
 * 判断一条作业「是否交过」，而不是「现在有没有在线提交内容」。
 *
 * 云谷的 getTaskResult 只返回学生自己上传的文件/正文。纸质提交、课上提交、
 * 老师手动标记的作业，状态已经是 已交 / 已确认，但接口返回空壳（content 和
 * fileList 都是 null）。如果只看接口，就会把已交的作业说成「没交」。
 *
 * 所以完成态以快照里的 doTaskStatus 为准；接口内容只作为未完成态的补充证据
 * （例如老师打回待修改时，仍能看出之前交过什么）。
 */
export function submissionSummary(task, result) {
  const files = Array.isArray(result?.fileList) ? result.fileList : [];
  const hasOnline =
    Boolean(result?.id) ||
    files.length > 0 ||
    Boolean(String(result?.content ?? '').trim());
  const settled = isSettled(task);
  return {
    submitted: settled || hasOnline,
    settled,
    hasOnlineRecord: hasOnline,
    doTaskStatus: task?.doTaskStatus ?? null,
  };
}

export function taskEntries(snapshot) {
  if (Array.isArray(snapshot?.tasks)) return snapshot.tasks;
  const data = snapshot?.data;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.taskList?.data)) return data.taskList.data;
  return [];
}

export function pendingEntries(snapshot) {
  return taskEntries(snapshot).filter(isPending);
}

export function findTask(snapshot, taskPublishId) {
  const wanted = String(taskPublishId ?? '');
  if (!wanted) return null;
  return (
    taskEntries(snapshot).find(
      (task) => String(task?.taskPublishId ?? '') === wanted,
    ) || null
  );
}

/**
 * Strip tags from the task description for use as LLM context. The HTML is
 * authored in an editor and can be ~70 KB of nested table markup, which would
 * otherwise swamp the prompt.
 */
/**
 * Tag-stripped copy of the requirement, for the model rather than for display.
 *
 * The 6000-char default used to be shared with the on-screen copy, which meant
 * a long assignment reached Hermes already cut off — the model was then asked
 * to answer rigorously from a brief it had never fully seen, and the only
 * honest move was to refuse. The cap is raised well past any realistic
 * requirement (and past the extractor's own 200k per file) while keeping an
 * explicit marker, so truncation can never be silent again.
 */
export function descriptionToText(html, limit = 40_000) {
  if (!html) return '';
  const text = String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > limit
    ? `${text.slice(0, limit)}\n\n【注意】作业要求原文到此为止被截断，以上并不是完整要求。若你的回答依赖被截掉的部分，请明确说明需要我补充哪一段，不要凭空推测。`
    : text;
}

export function scheduleEntries(snapshot) {
  const data = snapshot?.data;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.list)) return data.list;
  return [];
}
