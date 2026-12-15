import assert from 'node:assert/strict';
import { test } from 'node:test';

import { submissionSummary } from '@/lib/yungu/snapshots';

/**
 * 云谷的 getTaskResult 只给在线提交内容。纸质交、课上交、老师手动标记的作业
 * 状态已是 已交/已确认，但 content 和 fileList 都是 null —— 这时不能判成没交。
 */
test('submissionSummary：已交/已确认即使接口返回空壳也算已提交', () => {
  const empty = { content: null, fileList: null };

  for (const status of ['已交', '已确认']) {
    const out = submissionSummary({ doTaskStatus: status }, empty);
    assert.equal(out.submitted, true, status);
    assert.equal(out.settled, true, status);
    assert.equal(out.hasOnlineRecord, false, status);
    assert.equal(out.doTaskStatus, status);
  }
});

test('submissionSummary：未交且没有任何在线内容才算没交', () => {
  const out = submissionSummary(
    { doTaskStatus: '未交' },
    { content: null, fileList: null },
  );
  assert.equal(out.submitted, false);
  assert.equal(out.settled, false);
});

test('submissionSummary：未交但有文件或正文，说明交过东西', () => {
  const withFile = submissionSummary(
    { doTaskStatus: '未交' },
    { content: null, fileList: [{ fileId: 1 }] },
  );
  assert.equal(withFile.submitted, true);
  assert.equal(withFile.hasOnlineRecord, true);

  const withText = submissionSummary(
    { doTaskStatus: '未交' },
    { content: '答案正文', fileList: [] },
  );
  assert.equal(withText.submitted, true);
});

test('submissionSummary：待修改沿用接口内容，不因状态自动算已交', () => {
  const out = submissionSummary(
    { doTaskStatus: '待修改' },
    { content: '', fileList: null },
  );
  assert.equal(out.submitted, false);
  assert.equal(out.settled, false);
});

test('submissionSummary：快照里找不到任务时退回接口证据', () => {
  assert.equal(
    submissionSummary(null, { content: null, fileList: null }).submitted,
    false,
  );
  assert.equal(
    submissionSummary(null, { content: '', fileList: [{ fileId: 9 }] })
      .submitted,
    true,
  );
});
