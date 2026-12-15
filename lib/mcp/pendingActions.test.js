import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';

// 先定环境再加载模块：pending 目录指向临时目录，VAULT_PATH 指向另一个临时
// 目录，Vault 执行器测试才不会写到真实仓库。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-actions-test-'));
process.env.YUNGU_PENDING_ACTIONS_DIR = path.join(TMP, 'pending-actions');
process.env.VAULT_PATH = path.join(TMP, 'vault');
fs.mkdirSync(process.env.VAULT_PATH, { recursive: true });

// 批准路径会动态 import actionExecutors，其模块链 import 到 meetingPipeline/
// storage.js，该模块顶层会立刻 new S3Client 并强校验 access/secret key。
// 测试只跑 vault 执行器，给个占位值让 import 能过即可（不会真的连 S3）。
process.env.MEETING_S3_ACCESS_KEY = 'test-access-key';
process.env.MEETING_S3_SECRET_KEY = 'test-secret-key';

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const {
  prepareAction,
  decidePendingAction,
  readPending,
  writePending,
  listPendingActions,
  redactPending,
  PENDING_TTL_MS,
} = await import('@/lib/mcp/pendingActions');

test('未知动作被拒', async () => {
  await assert.rejects(
    prepareAction({ action: 'nope.does_not_exist', args: {} }),
    (e) => e?.reason === 'bad_args',
  );
});

test('参数校验失败被拒', async () => {
  await assert.rejects(
    prepareAction({ action: 'calendar.create', args: { start: '2026-09-30T10:00:00+08:00' } }),
    (e) => e?.reason === 'bad_args' && /summary/.test(e.message),
  );
});

test('prepare 只落待确认记录，不执行', async () => {
  const result = await prepareAction({
    action: 'vault.create',
    args: { directory: 'notes', filename: 'hello.md', content: '# hi' },
  });
  assert.equal(result.pending, true);
  assert.match(result.code, /^[a-f0-9]{16}$/);
  assert.ok(result.instruction.includes('确认'));
  assert.ok(!result.created && !('path' in result), 'prepare 不应返回执行结果');

  const rec = readPending(result.code);
  assert.ok(rec, '记录已落盘');
  assert.equal(rec.state, 'pending');
  assert.equal(rec.action, 'vault.create');
  assert.equal(rec.title, '新建笔记');
  assert.equal(rec.summary, '新建笔记 notes/hello.md');

  const listed = listPendingActions().map(redactPending);
  assert.ok(listed.some((r) => r.code === result.code));
  // vault 里此时不应有文件 —— prepare 只是登记
  assert.equal(fs.readdirSync(process.env.VAULT_PATH).length, 0);
});

test('拒绝路径：不触碰目标系统', async () => {
  const result = await prepareAction({
    action: 'dingtalk.send',
    args: { openConversationId: 'cid1', text: '测试消息' },
  });
  const outcome = await decidePendingAction(result.code, { approve: false });
  assert.equal(outcome.decided, 'rejected');
  assert.equal(readPending(result.code).state, 'rejected');
});

test('过期记录被清除', () => {
  const code = 'expireddeadbeef01';
  writePending({
    code,
    action: 'vault.create',
    args: {},
    state: 'pending',
    title: 'x',
    summary: 'x',
    createdAt: Date.now() - PENDING_TTL_MS - 1000,
    expiresAt: Date.now() - 1000,
  });
  assert.equal(readPending(code), null);
  assert.equal(
    fs.existsSync(path.join(process.env.YUNGU_PENDING_ACTIONS_DIR, `${code}.json`)),
    false,
  );
});

test('批准路径：真正执行 vault.create', async () => {
  const result = await prepareAction({
    action: 'vault.create',
    args: { directory: 'notes', filename: 'approved.md', content: '# 已批准' },
  });
  const outcome = await decidePendingAction(result.code, { approve: true });
  assert.equal(outcome.decided, 'approved');
  assert.equal(outcome.action, 'vault.create');
  assert.equal(outcome.result.created, true);
  assert.equal(outcome.result.path, path.join('notes', 'approved.md'));

  const written = fs.readFileSync(path.join(process.env.VAULT_PATH, 'notes', 'approved.md'), 'utf8');
  assert.equal(written, '# 已批准');
  assert.equal(readPending(result.code).state, 'done');
});

test('重复决定被拒', async () => {
  const result = await prepareAction({
    action: 'vault.create',
    args: { filename: 'x.md', content: 'a' },
  });
  await decidePendingAction(result.code, { approve: true });
  await assert.rejects(
    decidePendingAction(result.code, { approve: true }),
    (e) => e?.reason === 'conflict',
  );
});