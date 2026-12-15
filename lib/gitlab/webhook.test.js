import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeWebhook, secretMatches } from './webhook.js';

test('secretMatches accepts the exact secret only', () => {
  assert.equal(secretMatches('s3cret', 's3cret'), true);
  assert.equal(secretMatches('s3cret', 's3cre'), false);
  assert.equal(secretMatches('s3cret', 'wrong!'), false);
  assert.equal(secretMatches('', ''), false);
  assert.equal(secretMatches('s3cret', ''), false);
});

test('push payload maps to a branch event', () => {
  const event = normalizeWebhook({
    object_kind: 'push',
    ref: 'refs/heads/main',
    user_name: 'Alice',
    user_username: 'alice',
    commits: [{ id: 'a' }, { id: 'b' }],
    project: { id: 30, web_url: 'https://gitlab.example.com/alice/workdash' },
  });

  assert.equal(event.actionName, 'pushed_to');
  assert.equal(event.targetType, 'branch');
  assert.equal(event.title, 'main (2 commits)');
  assert.equal(event.projectId, 30);
  assert.equal(
    event.webUrl,
    'https://gitlab.example.com/alice/workdash/-/commits/main',
  );
});

test('a push with no commits is reported as a new branch', () => {
  const event = normalizeWebhook({
    object_kind: 'push',
    ref: 'refs/heads/feature/x',
    commits: [],
    project: { id: 1, web_url: 'https://gl/p' },
  });
  assert.equal(event.actionName, 'pushed_new');
  assert.equal(event.title, 'feature/x (0 commits)');
});

test('merge_request open/merge actions normalize to opened/merged', () => {
  const base = {
    object_kind: 'merge_request',
    project: { id: 7 },
    user: { username: 'alice', name: 'Alice' },
  };

  const opened = normalizeWebhook({
    ...base,
    object_attributes: { action: 'open', iid: 12, title: 'Add GitLab panel', url: 'https://gl/mr/12' },
  });
  assert.equal(opened.actionName, 'opened');
  assert.equal(opened.targetType, 'merge_request');
  assert.equal(opened.targetIid, 12);
  assert.equal(opened.webUrl, 'https://gl/mr/12');
  assert.equal(opened.authorName, 'Alice');

  const merged = normalizeWebhook({
    ...base,
    object_attributes: { action: 'merge', iid: 12, title: 'Add GitLab panel' },
  });
  assert.equal(merged.actionName, 'merged');
});

test('an unrecognised merge_request action is passed through', () => {
  const event = normalizeWebhook({
    object_kind: 'merge_request',
    project: { id: 7 },
    object_attributes: { action: 'approved', iid: 3, title: 'T' },
  });
  assert.equal(event.actionName, 'approved');
});

test('note payload keeps the body and the target type', () => {
  const event = normalizeWebhook({
    object_kind: 'note',
    project: { id: 7 },
    user: { username: 'reviewer', name: 'Rev' },
    merge_request: { iid: 4, title: 'Fix pipeline' },
    object_attributes: { note: '请补一个测试', url: 'https://gl/mr/4#note_1' },
  });

  assert.equal(event.actionName, 'commented');
  assert.equal(event.targetType, 'merge_request');
  assert.equal(event.title, 'Fix pipeline');
  assert.equal(event.noteBody, '请补一个测试');
  assert.equal(event.webUrl, 'https://gl/mr/4#note_1');
});

test('note on an issue without a title still produces an entry', () => {
  const event = normalizeWebhook({
    object_kind: 'note',
    project: { id: 7 },
    issue: { iid: 9 },
    object_attributes: { note: 'hi' },
  });
  assert.equal(event.targetType, 'issue');
  assert.equal(event.title, '评论');
});

test('pipeline payload builds a pipelines URL', () => {
  const event = normalizeWebhook({
    object_kind: 'pipeline',
    project: { id: 30, web_url: 'https://gl/p' },
    object_attributes: { id: 555, status: 'failed', ref: 'main' },
  });
  assert.equal(event.actionName, 'pipeline');
  assert.equal(event.title, 'failed @ main');
  assert.equal(event.webUrl, 'https://gl/p/-/pipelines/555');
});

test('an unknown kind still lands in the feed', () => {
  const event = normalizeWebhook({ object_kind: 'wiki_page', project: { id: 2 } });
  assert.equal(event.actionName, 'wiki_page');
  assert.equal(event.projectId, 2);
});

test('a malformed payload does not throw', () => {
  const event = normalizeWebhook({});
  assert.equal(event.actionName, 'unknown');
  assert.equal(event.projectId, null);
});
