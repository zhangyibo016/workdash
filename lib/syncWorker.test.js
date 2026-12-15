import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The write-back queue is fed by the task/project/meeting/idea PATCH routes,
 * the linker's bulk pass and the auto-archiver. Concurrency is 1 and each item
 * does vault I/O, so an unbounded pending list is a slow memory leak that also
 * makes edits appear to succeed long after they were made.
 *
 * Importing the module must not touch the database, which it does not: lib/db.js
 * is a lazy Proxy. The cap is therefore testable by filling the real queue.
 */
describe('syncWorker queue bound', () => {
  it('refuses work past the cap instead of queueing without limit', async () => {
    process.env.SYNC_WORKER_MAX_QUEUE = '20';
    const { enqueueWriteBack } = await import('./syncWorker.js?cap-test');

    // Every task references a nonexistent note, so each queued item settles as a
    // failure without waiting on a real vault write. We only care about how many
    // are accepted up front.
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        enqueueWriteBack({ noteId: `missing-${i}`, fields: { status: 'Doing' } }),
      ),
    );

    const accepted = results.filter((r) => !(r && r.error && /queue full/.test(r.error)));
    const rejected = results.filter((r) => r && r.error && /queue full/.test(r.error));

    // The queue drains between synchronous enqueues only if the work completed
    // instantly, so assert on the guarantee rather than an exact split: the
    // refusal must happen, and it must carry the documented failure shape that
    // every caller already handles (no thrown exception).
    assert.ok(rejected.length > 0, 'expected the queue to refuse some work');
    for (const result of rejected) {
      assert.equal(result.success, false);
      assert.match(result.error, /queue full \(\d+\/20\)/);
    }
    assert.ok(accepted.length <= 40);
  });
});
