import test from 'node:test';
import assert from 'node:assert/strict';
import { countItems, writeSnapshotGuarded, mergeCycleStatus } from './snapshotGuard.mjs';

/** 内存版快照存储，替掉文件系统。 */
function harness(initial = {}) {
  const store = { ...initial };
  const logs = [];
  return {
    store,
    logs,
    run: (name, value, keys, label) =>
      writeSnapshotGuarded({
        name,
        value,
        keys,
        label,
        readSnapshot: (n) => store[n] ?? null,
        writeSnapshot: (n, v) => {
          store[n] = v;
        },
        log: (m) => logs.push(m),
        now: () => '2026-11-27T05:00:00.000Z',
      }),
  };
}

const KEYS = ['tasks', 'items'];

test('countItems 取第一个命中的数组字段', () => {
  assert.equal(countItems({ tasks: [1, 2] }, KEYS), 2);
  assert.equal(countItems({ items: [1] }, KEYS), 1);
  assert.equal(countItems({}, KEYS), 0);
  assert.equal(countItems(null, KEYS), 0);
});

test('返回 0 条时保住旧快照并置 stale', () => {
  const h = harness({
    'tasks.json': { fetchedAt: 'old', tasks: [{ id: 1 }, { id: 2 }] },
  });
  const wrote = h.run('tasks.json', { fetchedAt: 'new', tasks: [] }, KEYS, 'tasks');
  assert.equal(wrote, false);
  assert.equal(h.store['tasks.json'].tasks.length, 2, '旧快照必须保留');
  assert.equal(h.store['status.json'].stale, 'tasks');
  assert.equal(h.store['status.json'].lastGoodAt, 'old');
  assert.ok(h.logs.some((m) => m.includes('returned 0 items')));
});

test('回归：成功抓取后必须清除 stale（旧实现会永久粘住）', () => {
  const h = harness({
    'tasks.json': { fetchedAt: 'old', tasks: [{ id: 1 }] },
    'status.json': { stale: 'tasks', lastEmptyAt: 't0', ok: true },
  });
  const wrote = h.run('tasks.json', { fetchedAt: 'fresh', tasks: [{ id: 1 }, { id: 2 }] }, KEYS, 'tasks');
  assert.equal(wrote, true);
  assert.equal(h.store['tasks.json'].fetchedAt, 'fresh');
  assert.equal(h.store['status.json'].stale, undefined, 'stale 必须被清除');
  assert.equal(h.store['status.json'].lastEmptyAt, undefined);
  assert.equal(h.store['status.json'].lastGoodAt, 'fresh');
  assert.equal(h.store['status.json'].ok, true, '其它字段不能丢');
});

test('只清自己的 label，不误清别的源的 stale', () => {
  const h = harness({
    'tasks.json': { fetchedAt: 'old', tasks: [{ id: 1 }] },
    'status.json': { stale: 'schedule' },
  });
  h.run('tasks.json', { fetchedAt: 'fresh', tasks: [{ id: 1 }] }, KEYS, 'tasks');
  assert.equal(h.store['status.json'].stale, 'schedule', '别的源的标记要留着');
});

test('首次抓取（无旧快照）返回 0 条也照写，不误判为退化', () => {
  const h = harness({});
  const wrote = h.run('tasks.json', { fetchedAt: 'first', tasks: [] }, KEYS, 'tasks');
  assert.equal(wrote, true);
  assert.equal(h.store['status.json'], undefined, '没有 stale 就不该写 status');
});

test('没有 status.json 时成功写入不报错', () => {
  const h = harness({ 'tasks.json': { fetchedAt: 'old', tasks: [{ id: 1 }] } });
  assert.equal(h.run('tasks.json', { fetchedAt: 'n', tasks: [{ id: 1 }] }, KEYS, 'tasks'), true);
  assert.equal(h.store['status.json'], undefined);
});

/* ── mergeCycleStatus：跨轮 read-modify-write 竞态回归 ───────────────────── */

test('回归：收尾合并不得把护栏刚清掉的 stale 写回来', () => {
  // 轮次开始时磁盘有 stale（内存副本因此带着它）
  const cycleStart = { stale: 'tasks', lastEmptyAt: 't0', ok: false };
  const cycleStatus = { ...cycleStart, ok: true, tasksFetchedAt: 'fresh', taskCount: 132 };
  // 轮次中途护栏成功抓取，已把磁盘上的 stale 清掉
  const onDiskNow = { ok: false, lastGoodAt: 'fresh' };

  const merged = mergeCycleStatus(onDiskNow, cycleStatus);
  assert.equal(merged.stale, undefined, 'stale 不能被内存副本复活');
  assert.equal(merged.lastEmptyAt, undefined);
  assert.equal(merged.lastGoodAt, 'fresh', '护栏写的 lastGoodAt 要保留');
  assert.equal(merged.ok, true, '本轮的其它字段照常生效');
  assert.equal(merged.taskCount, 132);
});

test('护栏本轮置位的 stale 必须保住（抓取真的返回 0 条）', () => {
  const cycleStatus = { ok: true, tasksFetchedAt: 'stamp' }; // 内存副本没有 stale
  const onDiskNow = { stale: 'tasks', lastEmptyAt: 'now', lastGoodAt: 'old' };
  const merged = mergeCycleStatus(onDiskNow, cycleStatus);
  assert.equal(merged.stale, 'tasks', '中途置位的 stale 不能被收尾抹掉');
  assert.equal(merged.lastGoodAt, 'old');
});

test('磁盘无 status 时合并退化为内存副本，且不带护栏字段', () => {
  const merged = mergeCycleStatus(null, { ok: true, stale: 'tasks' });
  assert.equal(merged.ok, true);
  assert.equal(merged.stale, undefined);
});
