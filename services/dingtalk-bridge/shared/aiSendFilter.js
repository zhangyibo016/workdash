/**
 * services/dingtalk-bridge/shared/aiSendFilter.js — one definition of "this
 * message was sent by our own AI, not by a human".
 *
 * DingTalk stamps agent-sent messages with messageAiSendFlag (e.g. "DWS" when
 * dws auto-replies or an agent sends on the user's behalf). Those messages are
 * not the person's words: letting them into the archive would have the model
 * learning its own verbal tics (「害」「呗」…). This filter used to live in four
 * places (collector.js, backfill.js, lib/fetch/sources/dingtalk.js,
 * scripts/dingtalk-vault-backfill.py) with subtly different shapes — this
 * module is the JS source of truth; the python backfill script imports the
 * same rule by porting it verbatim.
 */

/**
 * @param {object} msg - a dws message object
 * @returns {string|null} the flag value ("DWS", …) or null when human-sent
 */
export function aiSendFlag(msg) {
  const raw = msg?.messageAiSendFlag ?? msg?.aiSendFlag ?? null;
  if (raw === null || raw === undefined) return null;
  const flag = String(raw).trim();
  return flag === '' ? null : flag;
}

/**
 * @param {object} msg
 * @returns {boolean} true when the message must be dropped before storage
 */
export function isAiSent(msg) {
  return aiSendFlag(msg) !== null;
}
