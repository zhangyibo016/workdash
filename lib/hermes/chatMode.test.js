import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAT_MODES,
  DEFAULT_CHAT_MODE,
  normalizeChatMode,
  resolveChatMode,
} from './chatMode.js';

describe('normalizeChatMode', () => {
  it('accepts the known modes only', () => {
    assert.deepEqual(CHAT_MODES, ['hermes', 'dingtalk']);
    assert.equal(normalizeChatMode('hermes'), 'hermes');
    assert.equal(normalizeChatMode('dingtalk'), 'dingtalk');
  });

  it('rejects anything else instead of guessing', () => {
    assert.equal(normalizeChatMode(undefined), null);
    assert.equal(normalizeChatMode(null), null);
    assert.equal(normalizeChatMode(''), null);
    assert.equal(normalizeChatMode('DingTalk'), null);
    assert.equal(normalizeChatMode(0), null);
    assert.equal(normalizeChatMode({ mode: 'hermes' }), null);
  });
});

describe('resolveChatMode', () => {
  it('prefers an explicit valid mode (e.g. the URL hint)', () => {
    assert.equal(resolveChatMode('dingtalk', 'hermes'), 'dingtalk');
    assert.equal(resolveChatMode('hermes', 'dingtalk'), 'hermes');
  });

  it('falls back to the persisted mode', () => {
    assert.equal(resolveChatMode(null, 'dingtalk'), 'dingtalk');
    assert.equal(resolveChatMode(undefined, 'hermes'), 'hermes');
  });

  it('never returns an invalid or empty value', () => {
    assert.equal(resolveChatMode(null, null), DEFAULT_CHAT_MODE);
    assert.equal(resolveChatMode('bogus', ''), DEFAULT_CHAT_MODE);
    assert.equal(DEFAULT_CHAT_MODE, 'hermes');
  });
});
