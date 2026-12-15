import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { readCappedBody, scheduleDays } from './yungu.js';

// 课表工具必须把科目名和教室带出去。快照（schedule.json）里本来就有 name /
// location，早先 scheduleDays 只映射 start/end/course，模型于是只能答时间段，
// 甚至误判成「快照没有课程名」再让用户自己去 App 查。这里把字段锁死。
describe('scheduleDays', () => {
  const snapshot = {
    days: [
      {
        date: '2026-10-15',
        dayName: '周四',
        entries: [
          { start: '12:10', end: '12:50', name: '留白时光（高中）', location: 'D413', isCourse: true },
          { start: '07:00', end: null, name: '起床', location: null, isCourse: false },
        ],
      },
    ],
  };

  it('带出科目 name 与教室 location', () => {
    const [day] = scheduleDays(snapshot);
    assert.equal(day.date, '2026-10-15');
    assert.deepEqual(day.entries[0], {
      start: '12:10',
      end: '12:50',
      name: '留白时光（高中）',
      location: 'D413',
      course: true,
    });
  });

  it('作息条目同样是课表条目，但 course=false', () => {
    const [, rest] = scheduleDays(snapshot)[0].entries;
    assert.equal(rest.name, '起床');
    assert.equal(rest.course, false);
    assert.equal(rest.location, null);
  });

  it('字段缺失时 name/location 落成 null，而不是 undefined', () => {
    const [day] = scheduleDays({ days: [{ date: 'x', entries: [{ start: '08:00', end: '08:40' }] }] });
    assert.equal(day.entries[0].name, null);
    assert.equal(day.entries[0].location, null);
  });
});

/** 假 Response.body：按给定块大小吐字节。 */
async function* body(chunks) {
  for (const chunk of chunks) yield chunk;
}

// 这个函数挡的是「一个大文件把进程顶掉」。以前它先把整个响应 arrayBuffer() 读进
// 内存再判长度，于是上限只能定 50MB，结果 92.5MB 的课件整份读不到（面板显示
// 「读不到」）。改成流式计数后上限放到 150MB，判定还更可靠：云谷 302 到 OSS 后
// HEAD 根本没有 content-length，声明长度靠不住。
describe('readCappedBody', () => {
  it('在限内原样拼出字节', async () => {
    const out = await readCappedBody(
      body([Buffer.from('aaa'), Buffer.from('bb')]),
      1024,
    );
    assert.equal(out.toString(), 'aaabb');
    assert.equal(out.byteLength, 5);
  });

  it('空响应返回空 Buffer，而不是报错', async () => {
    assert.equal((await readCappedBody(body([]), 1024)).byteLength, 0);
  });

  it('超过上限立刻失败并带上 MB 数字', async () => {
    const cap = 3 * 1024 * 1024;
    const err = await readCappedBody(
      body([Buffer.alloc(2 * 1024 * 1024), Buffer.alloc(2 * 1024 * 1024)]),
      cap,
    ).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, '应抛错');
    assert.equal(err.reason, 'too_large');
    assert.match(err.message, /超过 3MB 上限/);
    assert.match(err.message, /读到 4MB/);
  });

  it('正好等于上限不算超（边界）', async () => {
    const out = await readCappedBody(body([Buffer.alloc(1024)]), 1024);
    assert.equal(out.byteLength, 1024);
  });
});
