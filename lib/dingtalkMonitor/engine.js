/**
 * lib/monitor/engine.js — 判定与生成（纯函数，无副作用，便于单测）。
 *
 * 两层：
 *   判定层 decide()  —— 规则优先（keyword / at_me / all，多选 OR 或 AND）。规则没命中且
 *                       开了 D（llmJudge）时才置 needsLlm，交给宿主决定要不要问模型。
 *   生成层 buildReply() —— 动态生成。P0 只实现 template；llm 由宿主注入 generate 回调
 *                       后可启用，未注入时返回 null 让宿主走 fallbackTemplate。
 *
 * 本模块不读文件、不发网络，输入输出都是纯数据，方便 serve 与 API 路由共用。
 */

/**
 * @typedef {object} NormalizedEvent
 * @property {string} messageId
 * @property {string} conversationId
 * @property {string} sender
 * @property {string} senderOpenDingTalkId
 * @property {string} content
 * @property {string} createTime
 * @property {string} type
 */

/** 把 dws flatten NDJSON 事件拍平成我们关心的字段（缺失一律空串，不抛错）。 */
export function normalizeEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const pick = (...keys) => {
    for (const key of keys) {
      const v = ev[key];
      if (v !== undefined && v !== null && v !== '') return String(v);
    }
    return '';
  };
  // 不同事件键（群/单聊）的负载字段命名不完全一致，尽量都兼容。
  const conversationId = pick(
    'conversation_id',
    'openConversationId',
    'conversationId',
    'cid',
  );
  if (!conversationId) return null;
  const content = pick('content', 'text', 'textContent', 'messageContent');
  // 纯媒体消息（图片/文件/名片等）没有可读文本，既判不了也回不了，直接跳过。
  if (!content.trim()) return null;
  // sender 可能是字符串，也可能是对象 { nick, staffId, ... }。
  let sender = '';
  for (const key of ['senderNick', 'senderNickName', 'nickName', 'senderName', 'sender_nick']) {
    if (ev[key]) {
      sender = String(ev[key]);
      break;
    }
  }
  if (!sender) {
    const s = ev.sender;
    if (s && typeof s === 'object') {
      for (const key of ['nick', 'name', 'senderNick', 'nickName', 'displayName']) {
        if (s[key]) {
          sender = String(s[key]);
          break;
        }
      }
    } else if (s) {
      sender = String(s);
    }
  }
  return {
    messageId: pick('message_id', 'openMessageId', 'messageId', 'event_id'),
    conversationId,
    sender,
    senderOpenDingTalkId: pick(
      'sender_open_dingtalk_id',
      'senderOpenDingTalkId',
      'senderStaffId',
      'senderId',
    ),
    content,
    createTime: pick('create_time', 'createTime'),
    type: pick('type', 'contentType', 'msgType'),
    // dws 代发（AI）的消息带 §messageAiSendFlag§（实测值 "DWS"）。事件负载里有就
    // 带上：AI 用本人账号发的话，只在发送那一刻「看起来像本人」，靠内容猜是猜
    // 不准的——钉钉自己的标记才是准的。
    aiSend: ['messageAiSendFlag', 'messageAiSendFlags', 'aiSendFlag', 'aiSendFlags']
      .map((key) => ev[key])
      .some((value) => value === true || (typeof value === 'string' && value.trim() !== '' && value !== 'false' && value !== '0')),
  };
}

/** 正则编译缓存：规则数量少且固定，按 pattern+flags 复用，避免每条消息重复编译。 */
const ruleRegexCache = new Map();
function ruleRegex(pattern, flags) {
  const key = `${flags || ''}|${pattern}`;
  let re = ruleRegexCache.get(key);
  if (!re) {
    re = new RegExp(pattern, flags || '');
    ruleRegexCache.set(key, re);
  }
  return re;
}

/** 单人判定：一条规则是否命中。`selfNames` 用于 at_me 的默认名单。 */
export function matchRule(rule, { content, selfNames }) {
  if (!rule || typeof rule !== 'object') return false;
  const text = String(content || '');
  if (rule.type === 'all') return true;
  if (rule.type === 'keyword') {
    // 无效规则（空关键词/坏正则）一律不命中，配置页会有红字提示。
    if (rule.invalid || !String(rule.pattern || '')) return false;
    try {
      return ruleRegex(rule.pattern, rule.flags).test(text);
    } catch {
      return false;
    }
  }
  if (rule.type === 'at_me') {
    const names = Array.isArray(rule.names) && rule.names.length
      ? rule.names
      : selfNames || [];
    return names.some((name) => name && text.includes(`@${name}`));
  }
  return false;
}

/**
 * 判定是否该回复。
 * @returns {{ match: boolean, needsLlm: boolean, matchedRule: object|null, reason: string }}
 */
export function decide(group, event, globalCfg) {
  const decision = group?.decision || {};
  const rules = Array.isArray(decision.rules) ? decision.rules : [];
  const selfNames = globalCfg?.selfNames || [];
  // 判定方式三选：rules=只按规则；llm=只交给模型判定（规则忽略）；
  // rules_then_llm=规则优先，没命中再问模型。
  const mode =
    decision.mode === 'llm'
      ? 'llm'
      : decision.mode === 'rules_then_llm'
        ? 'rules_then_llm'
        : 'rules';

  if (mode === 'llm') {
    // 每条消息都问模型；模型说不回就记 judged-no。
    return { match: false, needsLlm: true, matchedRule: null, reason: 'llm-mode' };
  }

  const judgeOn = mode === 'rules_then_llm' && Boolean(decision.llmJudge?.enabled);

  if (rules.length === 0) {
    return judgeOn
      ? { match: false, needsLlm: true, matchedRule: null, reason: 'no-rules' }
      : { match: false, needsLlm: false, matchedRule: null, reason: 'no-rules' };
  }

  const results = rules.map((rule) => ({
    rule,
    hit: matchRule(rule, { content: event.content, selfNames }),
  }));
  const hit = decision.requireAll
    ? results.every((r) => r.hit)
    : results.some((r) => r.hit);

  if (hit) {
    const first = results.find((r) => r.hit);
    return {
      match: true,
      needsLlm: false,
      matchedRule: first ? first.rule : null,
      reason: decision.requireAll ? 'all-rules' : 'any-rule',
    };
  }

  return judgeOn
    ? { match: false, needsLlm: true, matchedRule: null, reason: 'rule-miss' }
    : { match: false, needsLlm: false, matchedRule: null, reason: 'rule-miss' };
}

/** {sender} / {group} / {content} / {matched} 占位符替换。 */
export function fillTemplate(template, vars) {
  return String(template || '').replace(/\{(\w+)\}/g, (whole, key) => {
    if (!(key in vars)) return whole;
    return String(vars[key] ?? '');
  });
}

/** 单条回复上限：留足「把事说清楚」的空间，但不至于写成小作文。 */
const MAX_REPLY_LENGTH = 150;

function clampText(text) {
  return String(text || '').replace(/\s+$/, '').slice(0, MAX_REPLY_LENGTH);
}

/**
 * 生成回复文案。
 * @param {object} args
 * @param {NormalizedEvent} args.event
 * @param {object} args.group
 * @param {object} args.globalCfg
 * @param {object|null} args.matchedRule
 * @param {(ctx: object) => Promise<string|null>} [args.generate] 注入的 LLM 生成器（P2）
 * @returns {Promise<{ text: string|null, source: 'template'|'llm'|'fallback'|'llm-unavailable' }>}
 */
export async function buildReply({ event, group, globalCfg, matchedRule, generate }) {
  const reply = group?.reply || {};
  const vars = {
    sender: event.sender || '',
    group: group?.name || '',
    content: event.content || '',
    matched: matchedRule?.type === 'keyword' ? matchedRule.pattern : matchedRule?.type || '',
  };

  if (reply.mode === 'llm') {
    if (typeof generate === 'function') {
      try {
        const text = await generate({ event, group, globalCfg, matchedRule, vars });
        if (text && String(text).trim()) {
          return { text: clampText(text), source: 'llm' };
        }
      } catch {
        // 生成失败落到模板兜底
      }
    } else {
      // P0：LLM 尚未接线。明确标记来源，宿主据此走 fallbackTemplate。
      return { text: null, source: 'llm-unavailable' };
    }
    const fallback = fillTemplate(reply.fallbackTemplate || '', vars);
    return { text: clampText(fallback) || null, source: 'fallback' };
  }

  const text = fillTemplate(reply.template || reply.fallbackTemplate || '', vars);
  return { text: clampText(text) || null, source: 'template' };
}

/**
 * 回环保护：不回自己、不回其他机器人，防止 A↔B 死循环。
 * @returns {{ skip: boolean, reason?: string }}
 */
export function isSelfOrBot(event, globalCfg, env = process.env) {
  if (!globalCfg?.loopGuard) return { skip: false };
  // 钉钉自己标的「AI 代发」优先于一切名字判断：AI 借本人账号发的话也是 AI 发的，
  // 不能进知识库、不能算本人承诺。
  if (event.aiSend === true) return { skip: true, reason: 'ai-sent' };
  const selfId = env.DINGTALK_SELF_OPEN_ID || '';
  if (selfId && event.senderOpenDingTalkId && event.senderOpenDingTalkId === selfId) {
    return { skip: true, reason: 'self-open-id' };
  }
  const sender = String(event.sender || '').trim();
  if (sender && (globalCfg.selfNames || []).includes(sender)) {
    return { skip: true, reason: 'self-name' };
  }
  for (const hint of globalCfg.botHints || []) {
    if (hint && sender.toLowerCase().includes(String(hint).toLowerCase())) {
      return { skip: true, reason: `bot:${hint}` };
    }
  }
  return { skip: false };
}
