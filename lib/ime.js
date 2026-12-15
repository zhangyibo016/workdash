/**
 * lib/ime.js — 输入法（IME）组词状态判断。
 *
 * 为什么需要：中文输入法在候选框里按 Enter 上屏（比如拼音缓冲直接提交成
 * 英文），这次 keydown 同样会带着 `key === 'Enter'` 冒泡到输入框。如果业务
 * 代码只判断 `key === 'Enter'`，就会把「输入法上屏」当成「发送 / 搜索 / 确认」，
 * 于是打英文按回车直接把消息发出去了。
 *
 * 浏览器给出的信号有两个，不同浏览器/输入法组合只保证给出其中一个：
 *  - `nativeEvent.isComposing === true`（Chrome / Edge / Firefox 在上屏期间）
 *  - `keyCode === 229`（Safari 等老式信号，上屏期间的遗留值）
 */
export function isImeComposing(event) {
  if (!event) return false;
  return (
    event.nativeEvent?.isComposing === true ||
    event.isComposing === true ||
    event.keyCode === 229
  );
}
