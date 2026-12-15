import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';

// 让模块读到独立的临时目录，避免碰真实 ~/Downloads 和 ~/yungu-data。
// env 必须在动态 import 之前设置（静态 import 会先加载依赖，来不及）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'yungu-agent-tests-'));
process.env.YUNGU_DOWNLOAD_ROOT = path.join(TMP, 'Downloads');
process.env.YUNGU_PENDING_DIR = path.join(TMP, 'pending');
process.env.YUNGU_DATA_DIR = path.join(TMP, 'yungu-data');

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const {
  agentTools,
  findAgentTool,
  DOWNLOAD_ROOT,
  readPending,
  writePending,
  setPendingState,
  readSubmitReadyFiles,
  submitPrepare,
} = await import('@/lib/mcp/yunguAgentTools');

function touch(name, content = 'hello') {
  const p = path.join(DOWNLOAD_ROOT, name);
  fs.mkdirSync(DOWNLOAD_ROOT, { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

test('工具注册表：五个工具都在，元数据完整', () => {
  assert.deepEqual(
    agentTools.map((t) => t.name),
    [
      'yungu_list_tasks',
      'yungu_get_task',
      'yungu_download_attachment',
      'yungu_list_downloads',
      'yungu_submit_prepare',
    ],
  );
  for (const tool of agentTools) {
    assert.ok(tool.description?.length > 10, `${tool.name} 缺描述`);
    assert.equal(typeof tool.handler, 'function', `${tool.name} 缺 handler`);
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} 缺 schema`);
  }
  assert.ok(findAgentTool('yungu_list_tasks'));
  assert.equal(findAgentTool('not_a_tool'), null);
});

test('yungu_submit_prepare：args 校验', async () => {
  await assert.rejects(submitPrepare({ text: '只有正文没有任务' }), /taskPublishId/);
  await assert.rejects(
    submitPrepare({
      taskPublishId: '1',
      text: '',
      files: [],
    }),
    /至少需要文字或一个附件/,
  );
  // 任务不在快照里：文件校验之前先被挡下（不触碰云谷，也不写 pending）
  const err = await submitPrepare({
    taskPublishId: 'not-in-snapshot',
    text: 'hi',
  }).then(() => null, (e) => e);
  assert.ok(err, '应报错');
  assert.equal(err.reason, 'unknown_task');
});

test('pending 存储：写入→读取→改状态，过期自动清除', () => {
  const record = {
    code: 'a1b2c3d4e5f6',
    taskPublishId: '42',
    taskTitle: '测试作业',
    text: '正文',
    files: [],
    state: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  writePending(record);
  assert.equal(readPending('a1b2c3d4e5f6')?.state, 'pending');

  setPendingState('a1b2c3d4e5f6', 'rejected');
  assert.equal(readPending('a1b2c3d4e5f6')?.state, 'rejected');

  // 过期后 readPending 应把它物理清掉并返回 null
  writePending({ ...record, code: 'f6e5d4c3b2a1', expiresAt: Date.now() - 1000 });
  assert.equal(readPending('f6e5d4c3b2a1'), null);
  assert.equal(fs.existsSync(path.join(process.env.YUNGU_PENDING_DIR, 'f6e5d4c3b2a1.json')), false);
});

test('沙箱：Downloads 内的文件可进入待提交内容', () => {
  const p = touch('小白鼠.txt', '正文内容');
  const files = readSubmitReadyFiles([{ name: '小白鼠.txt', path: p, size: 12 }]);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, '小白鼠.txt');
  assert.equal(files[0].buffer.toString('utf8'), '正文内容');
});

test('沙箱：Downloads 之外的文件被拒', () => {
  const outside = path.join(TMP, 'outside.txt');
  fs.writeFileSync(outside, 'secret');
  assert.throws(
    () => readSubmitReadyFiles([{ name: 'outside.txt', path: outside, size: 6 }]),
    (err) => err?.reason === 'outside_downloads',
  );
});

test('沙箱：附件丢失被拒', () => {
  assert.throws(
    () => readSubmitReadyFiles([{ name: 'ghost.txt', path: path.join(DOWNLOAD_ROOT, 'ghost.txt'), size: 1 }]),
    /附件丢失/,
  );
});

/* ─────────────── yungu_list_tasks：欠交优先 + 反捏造元数据 ─────────────── */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const NOW = Date.now();

const listTasksTool = findAgentTool('yungu_list_tasks').handler;

function writeTasksSnapshot(tasks, fetchedAt = new Date(NOW).toISOString()) {
  fs.mkdirSync(process.env.YUNGU_DATA_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(process.env.YUNGU_DATA_DIR, 'tasks.json'),
    JSON.stringify({ fetchedAt, ok: true, tasks }),
  );
}

const FIXTURE = [
  {
    taskPublishId: '1',
    title: 'Due today',
    courseName: '语文 I',
    doTaskStatus: '未交',
    deadline: '10-13 22:00',
    deadlineTimeMillis: NOW + 3 * HOUR_MS,
    attachments: [],
  },
  {
    taskPublishId: '2',
    title: 'Overdue one',
    courseName: '大学AI建模与算法 I',
    doTaskStatus: '未交',
    deadline: '10-08 22:00',
    deadlineTimeMillis: NOW - 5 * DAY_MS,
    attachments: [{ id: 9 }],
  },
  {
    taskPublishId: '3',
    title: 'Rework please',
    courseName: '荣誉物理 I',
    doTaskStatus: '待修改',
    deadline: '10-20 22:00',
    deadlineTimeMillis: NOW + 7 * DAY_MS,
  },
  {
    taskPublishId: '4',
    title: 'Graded already',
    courseName: 'S Academic English 1 I',
    doTaskStatus: '已确认',
    ifTimeout: true,
    deadline: '10-08 22:00',
    deadlineTimeMillis: NOW - 5 * DAY_MS,
  },
  {
    taskPublishId: '5',
    title: 'Submitted',
    courseName: '设计 I',
    doTaskStatus: '已交',
    deadline: '10-05 22:00',
    deadlineTimeMillis: NOW - 8 * DAY_MS,
  },
];

test('list_tasks：默认只列未交/待修改，按截止升序，并给出计数', async () => {
  writeTasksSnapshot(FIXTURE);
  const out = await listTasksTool({});
  assert.deepEqual(
    out.tasks.map((t) => t.title),
    ['Overdue one', 'Due today', 'Rework please'],
  );
  assert.equal(out.scope, 'pending');
  assert.equal(out.pendingCount, 3);
  assert.equal(out.totalInSnapshot, 5);
  assert.equal(out.matchedCount, 3);
  assert.equal(out.returned, 3);
  assert.equal(
    out.tasks.some((t) => t.title === 'Graded already'),
    false,
  );
  assert.equal(out.tasks[0].uiStatus, '已逾期');
  assert.equal(out.tasks[1].uiStatus, '即将截止');
  assert.equal(out.tasks[2].uiStatus, '待修改');
  assert.equal(out.tasks[0].attachmentCount, 1);
});

test('list_tasks：已确认不参与欠交，并把释义和 ifTimeout 的坑一起返回', async () => {
  writeTasksSnapshot(FIXTURE);
  const out = await listTasksTool({});
  assert.match(out.statusLegend['已确认'], /完成态/);
  assert.match(out.statusLegend['待修改'], /欠交/);
  assert.match(out.ifTimeoutLegend, /交晚了/);
  assert.match(out.completeness, /完整结果/);
  assert.match(out.discipline, /不得翻译/);
  assert.equal(out.dataWarning, undefined);
});

test('list_tasks：status=all 才含已完成，course 支持子串过滤', async () => {
  writeTasksSnapshot(FIXTURE);
  const all = await listTasksTool({ status: 'all' });
  assert.equal(all.matchedCount, 5);
  assert.equal(all.scope, 'all');

  // 完成态过了截止时间也不该挂「已逾期」：这是把已确认说成没做的直接诱因。
  const settled = all.tasks.filter((t) => ['已交', '已确认'].includes(t.doTaskStatus));
  assert.equal(settled.length, 2);
  for (const task of settled) assert.equal(task.dueHint, null);
  assert.equal(all.tasks.find((t) => t.taskPublishId === '1').dueHint !== null, true);
  assert.match(all.dueHintLegend, /只对未交\/待修改/);

  const oneCourse = await listTasksTool({ status: 'all', course: '荣誉物理' });
  assert.deepEqual(
    oneCourse.tasks.map((t) => t.title),
    ['Rework please'],
  );
  assert.equal(oneCourse.matchedCount, 1);
});

test('list_tasks：非法 status 报 bad_args，快照为空时报 dataWarning 而不是「没有作业」', async () => {
  writeTasksSnapshot(FIXTURE);
  const err = await listTasksTool({ status: 'everything' }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err, '应报错');
  assert.equal(err.reason, 'bad_args');

  writeTasksSnapshot([]);
  const empty = await listTasksTool({ status: 'all' });
  assert.match(empty.dataWarning, /不能据此判断/);
});

test('list_tasks：超过 100 条时明确声明截断', async () => {
  const many = Array.from({ length: 130 }, (_, i) => ({
    taskPublishId: String(1000 + i),
    title: `T${i}`,
    courseName: '语文 I',
    doTaskStatus: '未交',
    deadlineTimeMillis: NOW + i * HOUR_MS,
  }));
  writeTasksSnapshot(many);
  const out = await listTasksTool({});
  assert.equal(out.returned, 100);
  assert.equal(out.matchedCount, 130);
  assert.match(out.completeness, /还有 30 条没列出/);
});