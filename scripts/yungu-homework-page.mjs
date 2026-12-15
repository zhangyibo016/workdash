#!/usr/bin/env node
/**
 * 云谷待办作业 → 知识库页面。
 *
 * 背景：云谷采集器把干净的作业数据写进 yungu-data/tasks.json，但快照页
 * （yungu/任务/快照.md）只存接口原始 JSON，而且超过 8000 字就被截断，可读部分
 * 只剩「data：2 项」——模型在记忆里根本拿不到作业，问「我有哪些作业」只能靠猜
 * （这就是它编出「生物三张」的土壤）。
 *
 * 这个脚本把 tasks.json 摊成一张人可读的表，写进 vault，让 GBrain 能检索到真数据。
 * 由 crontab 每 10 分钟跑一次（与采集器轮询同频）。
 *
 * 用法：node scripts/yungu-homework-page.mjs [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';

const TASKS_FILE =
  process.env.YUNGU_TASKS_FILE ||
  path.join(process.env.HOME || '/tmp', 'workdash', 'yungu-data', 'tasks.json');
const OUT_DIR =
  process.env.YUNGU_HOMEWORK_DIR ||
  path.join(process.env.HOME || '/tmp', 'workdash', 'vault', 'yungu', '作业');
const OUT_FILE = path.join(OUT_DIR, '待办作业.md');
const DRY = process.argv.includes('--dry-run');
const MAX_ROWS = 60;

const OPEN_STATUS = new Set(['未交', '待修改', '未完成', '进行中']);

function loadTasks() {
  const raw = fs.readFileSync(TASKS_FILE, 'utf8');
  const data = JSON.parse(raw);
  return {
    fetchedAt: data.fetchedAt || '',
    counts: data.counts || {},
    tasks: Array.isArray(data.tasks) ? data.tasks : [],
  };
}

/** 截止时间：优先用毫秒时间戳（带年份），否则退回接口给的 MM-DD HH:mm。 */
function deadlineOf(task) {
  const ms = Number(task.deadlineTimeMillis);
  if (Number.isFinite(ms) && ms > 0) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(
      d.getHours(),
    )}:${p(d.getMinutes())}`;
  }
  return String(task.deadline || '');
}

function statusOf(task) {
  const s = String(task.doTaskStatus || '').trim();
  if (s) return s;
  const id = Number(task.doTaskStatusId);
  return id === 4 ? '已交' : id === 3 ? '待修改' : id === 1 ? '未交' : '未知';
}

function cell(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim();
}

function main() {
  const { fetchedAt, counts, tasks } = loadTasks();
  const open = tasks
    .filter((t) => OPEN_STATUS.has(statusOf(t)))
    .sort((a, b) => {
      const am = Number(a.deadlineTimeMillis) || 0;
      const bm = Number(b.deadlineTimeMillis) || 0;
      return am - bm;
    });

  const submitted = tasks.filter((t) => statusOf(t) === '已交').length;
  const captured = fetchedAt ? new Date(fetchedAt) : new Date();
  const stamp = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(captured);

  // 采集器停摆时作业页会跟着变旧。明确标出来，免得模型把上周的作业当成今天说。
  const ageHours = Math.max(0, (Date.now() - captured.getTime()) / 3600000);
  const staleNote =
    ageHours >= 2 ? `（⚠️ 已 ${Math.round(ageHours)} 小时未更新，可能过期）` : '';

  const lines = [
    '---',
    'Type: source',
    'title: 云谷 · 待办作业',
    'Source: yungu',
    `FetchedAt: '${captured.toISOString()}'`,
    'tags:',
    '  - yungu',
    '  - 作业',
    '---',
    '# 云谷 · 待办作业',
    '',
    `> 数据来自云谷任务中心，抓取于 ${stamp}${staleNote}。当前待办 ${open.length} 项` +
      `（未交 ${counts.dueTomorrowCount ?? '—'} 项明天到期）。已交 ${submitted} 项不计入本页。`,
    '',
    '| 课程 | 作业 | 截止 | 状态 |',
    '| --- | --- | --- | --- |',
  ];

  if (open.length) {
    for (const t of open.slice(0, MAX_ROWS)) {
      lines.push(
        `| ${cell(t.courseName)} | ${cell(t.title)} | ${cell(deadlineOf(t))} | ${cell(
          statusOf(t),
        )} |`,
      );
    }
  } else {
    lines.push('| — | 没有待办作业 | — | — |');
  }
  if (open.length > MAX_ROWS) {
    lines.push('', `_（共 ${open.length} 项，这里列前 ${MAX_ROWS} 项）_`);
  }
  lines.push('');

  // 按课程归并一行摘要，方便模型直接列科目（不带数量就更容易说错）。
  const byCourse = new Map();
  for (const t of open) {
    const key = String(t.courseName || '其他').trim();
    byCourse.set(key, (byCourse.get(key) || 0) + 1);
  }
  if (byCourse.size) {
    lines.push(
      '## 按课程汇总',
      '',
      [...byCourse.entries()]
        .map(([course, n]) => `- ${course}：${n} 项`)
        .join('\n'),
      '',
    );
  }

  const body = lines.join('\n');
  if (DRY) {
    process.stdout.write(body);
    return;
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const prev = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : '';
  // 内容没变就不写，避免无谓地触发 GBrain 重新索引。
  const comparable = (s) => s.replace(/^> .*抓取于.*$/m, '').trim();
  if (comparable(prev) === comparable(body)) {
    console.log(`[yungu-homework] 无变化，跳过（待办 ${open.length} 项）`);
    return;
  }
  fs.writeFileSync(OUT_FILE, body);
  console.log(
    `[yungu-homework] 已写入 ${OUT_FILE}（待办 ${open.length} 项：${[
      ...byCourse.keys(),
    ].join('、')}）`,
  );

  // 产页后立刻敲一次去抖 sync hook，别干等每小时的 gbrain-cycle free：
  // 本页 10 分钟一产、同步一小时一轮，最坏能差 ~50 分钟（2026-11-27 实测滞后 17 分钟）。
  // best-effort：hook 不在或超时都不影响产页。main 是同步函数，故不 await；
  // 未完成的 fetch 会撑住事件循环，进程不会提前退出。
  const hook = process.env.GBRAIN_SYNC_HOOK_URL || 'http://127.0.0.1:9103/sync';
  fetch(hook, { method: 'POST', signal: AbortSignal.timeout(5000) })
    .then(() => console.log('[yungu-homework] 已触发 GBrain 同步'))
    .catch((err) =>
      console.warn('[yungu-homework] 触发同步失败（不影响产页）:', err?.message || err),
    );
}

main();
