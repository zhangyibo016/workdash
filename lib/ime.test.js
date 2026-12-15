import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isImeComposing } from './ime.js';

function keydown({ keyCode, isComposing, nativeIsComposing }) {
  return {
    keyCode,
    isComposing,
    nativeEvent: { isComposing: nativeIsComposing },
  };
}

describe('lib/ime — isImeComposing', () => {
  it('组词中的回车（Chrome 信号：nativeEvent.isComposing）视为 IME', () => {
    assert.equal(isImeComposing(keydown({ keyCode: 13, nativeIsComposing: true })), true);
  });

  it('组词中的回车（Safari 信号：keyCode 229）视为 IME', () => {
    assert.equal(isImeComposing(keydown({ keyCode: 229 })), true);
  });

  it('直接暴露的 isComposing 也被识别', () => {
    assert.equal(isImeComposing(keydown({ isComposing: true })), true);
  });

  it('普通回车（keyCode 13、非组词）不是 IME', () => {
    assert.equal(isImeComposing(keydown({ keyCode: 13 })), false);
  });

  it('空/非法事件返回 false，不抛错', () => {
    assert.equal(isImeComposing(null), false);
    assert.equal(isImeComposing(undefined), false);
    assert.equal(isImeComposing({}), false);
  });
});
