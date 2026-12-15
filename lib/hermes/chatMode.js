/**
 * Chat workspace mode (Hermes chat vs DingTalk messages).
 *
 * Kept separate from panelState so the Header tabs, the workspace and the URL
 * hydration all agree on what counts as a valid mode. Persisted panel state is
 * the source of truth; the `?chatMode=` query is only an entry hint (deep link
 * or share link) applied once, then mirrored back to the address bar.
 */

export const CHAT_MODES = ['hermes', 'dingtalk'];

export const DEFAULT_CHAT_MODE = 'hermes';

/**
 * @param {unknown} value
 * @returns {'hermes' | 'dingtalk' | null} null when the value is not a mode
 */
export function normalizeChatMode(value) {
  return typeof value === 'string' && CHAT_MODES.includes(value)
    ? value
    : null;
}

/**
 * Pick the mode to render: an explicit valid mode wins, otherwise the stored
 * one, otherwise the default.
 *
 * @param {unknown} value
 * @param {unknown} [fallback]
 * @returns {'hermes' | 'dingtalk'}
 */
export function resolveChatMode(value, fallback = DEFAULT_CHAT_MODE) {
  return (
    normalizeChatMode(value) ||
    normalizeChatMode(fallback) ||
    DEFAULT_CHAT_MODE
  );
}
