import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAttribute,
  normalizeMessage,
  normalizeMessages,
  messageTypeLabel,
  messageLink,
  messageIds,
  unreadEntries,
  unreadCount,
  toBool,
} from './messages.js';

test('parseAttribute accepts objects, JSON strings, and rejects junk', () => {
  assert.deepEqual(parseAttribute({ taskPublishId: 1 }), { taskPublishId: 1 });
  assert.deepEqual(parseAttribute('{"taskPublishId":91191}'), {
    taskPublishId: 91191,
  });
  assert.equal(parseAttribute(null), null);
  assert.equal(parseAttribute(''), null);
  assert.equal(parseAttribute('not json'), null);
  assert.equal(parseAttribute('"a string"'), null);
});

test('normalizeMessage maps the wire shape and floats taskPublishId up', () => {
  const message = normalizeMessage({
    messageId: 12345,
    messageType: 19,
    title: '  需重新提交  ',
    content: '作业被退回',
    senderName: '张老师',
    senderAvatar: 'https://x/a.png',
    messageSendTime: '2026-10-01 09:30:00',
    messageUrl: 'https://task.yungu.org/x',
    ifRead: false,
    attribute: '{"taskPublishId":91191,"taskTitle":"数学"}',
  });
  assert.equal(message.id, '12345');
  assert.equal(message.messageId, 12345);
  assert.equal(message.messageType, 19);
  assert.equal(message.title, '需重新提交');
  assert.equal(message.senderName, '张老师');
  assert.equal(message.ifRead, false);
  assert.equal(message.taskPublishId, '91191');
});

test('normalizeMessage falls back to `read` when `ifRead` is absent', () => {
  const read = normalizeMessage({ messageId: 1, read: true, messageType: 2 });
  assert.equal(read.ifRead, true);
  const unread = normalizeMessage({ messageId: 2, read: false, messageType: 2 });
  assert.equal(unread.ifRead, false);
});

test('normalizeMessage tolerates missing server fields', () => {
  const message = normalizeMessage({ messageId: 7 });
  assert.equal(message.id, '7');
  assert.equal(message.title, '');
  assert.equal(message.senderName, null);
  assert.equal(message.sendTime, null);
  assert.equal(message.taskPublishId, null);
  assert.equal(message.ifRead, false);
  assert.equal(normalizeMessage(null), null);
});

test('normalizeMessages drops rows without a numeric messageId', () => {
  const list = normalizeMessages([
    { messageId: 1 },
    { id: 99 },
    { title: 'no id' },
    null,
  ]);
  assert.equal(list.length, 1);
  assert.deepEqual(
    list.map((m) => m.messageId),
    [1],
  );
});

test('messageTypeLabel covers known types and degrades for unknown ones', () => {
  assert.equal(messageTypeLabel(19), '需重新提交');
  assert.equal(messageTypeLabel('2'), '作业有新评论');
  assert.equal(messageTypeLabel(999), '通知 #999');
  assert.equal(messageTypeLabel(null), '通知');
});

test('messageLink prefers the in-app task deep link', () => {
  assert.deepEqual(messageLink({ taskPublishId: '91191' }), {
    href: '/yungu/task/91191',
    external: false,
  });
  assert.deepEqual(
    messageLink({ taskPublishId: null, messageUrl: 'https://a/b' }),
    { href: 'https://a/b', external: true },
  );
  assert.equal(messageLink({}), null);
});

test('messageIds de-duplicates and ignores non-numeric ids', () => {
  assert.deepEqual(
    messageIds([
      { messageId: 5 },
      { messageId: '5' },
      { messageId: 6 },
      { messageId: null },
      { messageId: 'x' },
    ]),
    [5, 6],
  );
});

test('unreadEntries accepts modern and legacy snapshot shapes', () => {
  assert.deepEqual(unreadEntries({ messages: [{ id: 1 }] }), [{ id: 1 }]);
  assert.deepEqual(unreadEntries({ data: [{ id: 2 }] }), [{ id: 2 }]);
  assert.deepEqual(unreadEntries({}), []);
  assert.deepEqual(unreadEntries(null), []);
});

test('unreadCount counts held rows, not the remote total', () => {
  assert.equal(unreadCount({ messages: [{}, {}], unreadTotal: 99 }), 2);
  assert.equal(unreadCount({}), 0);
});

test('toBool understands the strings the wire might send', () => {
  assert.equal(toBool(true), true);
  assert.equal(toBool('true'), true);
  assert.equal(toBool('1'), true);
  assert.equal(toBool(1), true);
  assert.equal(toBool(false), false);
  assert.equal(toBool('false'), false);
  assert.equal(toBool(0), false);
  assert.equal(toBool(null), false);
  assert.equal(toBool(''), false);
});
