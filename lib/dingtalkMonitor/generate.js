/**
 * lib/dingtalkMonitor/generate.js — 回复内容的动态生成（P2）。
 *
 * 模型不在这里配置：配置只存「模型中枢」里的变量名，运行时从这里解析出
 * 接口/密钥/模型名。这样密钥永远只留在中枢（/app/models/models.json），
 * 监控配置里不落任何密钥。
 *
 * 纯 node（只用 node: 内置 + fetch）：常驻服务（services/dingtalk-monitor）
 * 与 Next 侧都能用同一份逻辑，互不依赖路径别名。
 *
 * 生成失败一律抛错或返回 null，由引擎回落到模板兜底文案 —— 自动回复宁可
 * 发一句朴素的话，也不要因为模型抖动静默。
 */

import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import net from 'node:net';

// 模型中枢走 https（如 api.stepfun.com），该域名解析出不可达的 IPv6 + 建联
// 需要 >1s 的 IPv4。undici（global fetch）的 Happy-Eyeballs 每个地址只试
// 250ms，IPv4 还没建联就被整体放弃 → 「fetch failed」，生成层全挂。
// IPv4 优先 + 关掉自动选路，让 connect 直接走 v4。
// 必须放在这个模块里（真正发请求的地方），monitor.js 里那份只覆盖常驻进程。
dns.setDefaultResultOrder('ipv4first');
try {
  net.setDefaultAutoSelectFamily(false);
} catch {
  /* 旧 Node 没有这个 API，忽略 */
}

const MODELS_DIR = process.env.MODELS_DIR || '/app/models';
const MODELS_FILE = path.join(MODELS_DIR, 'models.json');

/** OpenAI 兼容的默认系统提示；群可覆写。 */
export const DEFAULT_SYSTEM_PROMPT =
  '你在钉钉里代表「张三」本人回复消息。口吻自然、简洁、像本人发微信，' +
  '不要用客服腔，不要罗列条目，不要暴露你是 AI。只输出要发的一段话，' +
  '不要加引号或前后缀。信息不足时用一句话回应并表示稍后跟进。' +
  '回复长度跟着内容走：闲聊一两句就行，问到具体事情就把信息说清楚，别长篇大论也别敷衍。' +
  '不许编造事实：作业、课程、截止时间、金额、数量、科目、人名，只能来自给你的资料；' +
  '资料里没有就回「我查一下，等下回你」，绝不凭印象罗列科目或张数。';

function readRegistry() {
  try {
    return JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'));
  } catch {
    return { variables: {} };
  }
}

/**
 * 把监控配置里的变量名解析成一套可用的模型参数。
 * 先按变量 id 精确匹配，再退回按 label 匹配（页面显示的是 label）。
 * @returns {{ id: string, baseUrl: string, apiKey: string, model: string, apiMode: string } | null}
 */
export function resolveModelVariable(variableId) {
  const want = String(variableId || '').trim();
  if (!want) return null;
  const vars = readRegistry().variables || {};
  let id = vars[want] ? want : '';
  if (!id) {
    for (const [key, value] of Object.entries(vars)) {
      if (String(value?.label || '') === want) {
        id = key;
        break;
      }
    }
  }
  if (!id) return null;
  const v = vars[id] || {};
  return {
    id,
    baseUrl: String(v.base_url || '').replace(/\/$/, ''),
    apiKey: String(v.api_key || ''),
    model: String(v.model || ''),
    apiMode: String(v.api_mode || 'chat_completions'),
  };
}

/** 列给页面选：只暴露非敏感的定位信息，不带密钥。 */
export function listModelVariables() {
  const vars = readRegistry().variables || {};
  return Object.entries(vars).map(([id, v]) => ({
    id,
    label: String(v?.label || id),
    model: String(v?.model || ''),
    baseUrl: String(v?.base_url || ''),
    hasKey: Boolean(v?.api_key),
  }));
}

function textFromAnthropic(body) {
  return (body?.content || [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/**
 * 单轮补全。抛出可读错误，调用方负责回落。
 * @param {object} args
 * @param {object} args.modelVar resolveModelVariable 的结果
 * @param {string} args.system
 * @param {string} args.user
 * @param {number} [args.maxTokens]
 * @param {number} [args.temperature]
 * @param {number} [args.timeoutMs]
 */
export async function completeChat({
  modelVar,
  system,
  user,
  maxTokens = 800,
  temperature = 0.6,
  timeoutMs = 30000,
  reasoningEffort = null,
}) {
  const message = await completeChatMessage({
    modelVar,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    maxTokens,
    temperature,
    timeoutMs,
    reasoningEffort,
  });
  // 普通补全也可能被模型塞进工具调用文本（尤其系统提示词里提过工具时），兜底剥掉。
  return stripToolCallMarkup(message.content);
}

/**
 * 把 GLM 系模型以文本形式输出的工具调用
 * （<tool_call><function=name><parameter=k>value</parameter>…</function></tool_call>）
 * 解析成结构化 tool_calls，并从正文里剥掉这些标记。
 */
export function parseTextToolCalls(text) {
  const calls = [];
  const callRe = /<tool_call>\s*<function=([^>]+)>([\s\S]*?)<\/function>\s*(?:<\/tool_call>|$)/g;
  const remainingText = text.replace(callRe, (_m, name, paramsBlock) => {
    const args = {};
    const paramRe = /<parameter=([^>]+)>\s*([\s\S]*?)\s*(?:<\/parameter>|$)/g;
    for (const match of String(paramsBlock).matchAll(paramRe)) {
      const key = String(match[1]).trim();
      const rawValue = String(match[2] ?? '').trim();
      try {
        args[key] = JSON.parse(rawValue);
      } catch {
        args[key] = rawValue;
      }
    }
    calls.push({
      id: `textcall-${calls.length}-${Date.now().toString(36)}`,
      type: 'function',
      function: { name: String(name).trim(), arguments: JSON.stringify(args) },
    });
    return '';
  });
  return { calls, remainingText };
}

/** 兜底剥离正文里残留的任何工具调用标记（无论解析是否成功，都绝不发进群里）。 */
export function stripToolCallMarkup(text) {
  return String(text || '')
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/g, '')
    .replace(/<\/?function=[^>]*>|<\/function>|<\/?parameter=[^>]*>|<\/parameter>/g, '')
    .trim();
}

/**
 * 带工具的单次补全：返回 { content, toolCalls, raw }。
 * 只有 OpenAI 兼容模式支持 tools；Anthropic 模式忽略 tools（回落到普通补全）。
 */
export async function completeChatMessage({
  modelVar,
  messages,
  tools = null,
  maxTokens = 800,
  temperature = 0.6,
  timeoutMs = 30000,
  reasoningEffort = null,
}) {
  if (!modelVar) throw new Error('未解析到模型变量（检查监控配置里的模型中枢变量名）');
  if (!modelVar.baseUrl) throw new Error(`模型变量 ${modelVar.id} 没有接口地址`);
  if (!modelVar.model) throw new Error(`模型变量 ${modelVar.id} 没有模型名`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (modelVar.apiMode === 'anthropic_messages') {
      const system = messages.find((m) => m.role === 'system')?.content || '';
      const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      const res = await fetch(`${modelVar.baseUrl}/messages`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'x-api-key': modelVar.apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: modelVar.model,
          system,
          messages: [{ role: 'user', content: user }],
          max_tokens: maxTokens,
          temperature,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const text = textFromAnthropic(body);
      if (!text) throw new Error('LLM 返回空内容');
      return { content: text, toolCalls: [], raw: body };
    }

    // 默认 chat_completions（OpenAI 兼容）。
    const payload = {
      model: modelVar.model,
      messages,
      max_tokens: maxTokens,
      temperature,
    };
    // 推理模型的思考 token 会吃满 max_tokens、导致 content 为空。
    // 调用方明确要「别想太久」时透传这个字段（网关支持 none/low/medium/high）。
    if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
    if (Array.isArray(tools) && tools.length) {
      payload.tools = tools;
      payload.tool_choice = 'auto';
    }
    const res = await fetch(`${modelVar.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${modelVar.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    const message = body?.choices?.[0]?.message || {};
    let text = String(message.content || '').trim();
    let toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    // 部分网关/模型（GLM 系常见）不走结构化 tool_calls 协议，而是把工具调用
    // 以 <tool_call><function=...><parameter=...> 文本形式写进 content。
    // 不解析的话这段原文会被当成回复直接发到群里。
    if (!toolCalls.length && text.includes('<tool_call')) {
      const parsed = parseTextToolCalls(text);
      if (parsed.calls.length) {
        toolCalls = parsed.calls;
        text = parsed.remainingText.trim();
      }
    }
    if (!text && !toolCalls.length) {
      // reasoning 模型的思考长度随输入波动：思考没结束 max_tokens 就耗尽时，
      // content 和 tool_calls 会双空（finish_reason=length）；网关偶发空 body 同样如此。
      // 先自动重试一次（翻倍预算 + 降推理档），而不是直接抛错打断整条工具链路。
      const retryPayload = {
        ...payload,
        max_tokens: (payload.max_tokens || maxTokens) * 2,
      };
      if (modelVar.apiMode !== 'anthropic_messages') {
        retryPayload.reasoning_effort = 'low';
      }
      const retryRes = await fetch(`${modelVar.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${modelVar.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(retryPayload),
      });
      const retryBody = await retryRes.json().catch(() => ({}));
      if (!retryRes.ok) throw new Error(`LLM HTTP ${retryRes.status}`);
      const retryMessage = retryBody?.choices?.[0]?.message || {};
      text = String(retryMessage.content || '').trim();
      toolCalls = Array.isArray(retryMessage.tool_calls) ? retryMessage.tool_calls : [];
      if (!toolCalls.length && text.includes('<tool_call')) {
        const parsed = parseTextToolCalls(text);
        if (parsed.calls.length) {
          toolCalls = parsed.calls;
          text = parsed.remainingText.trim();
        }
      }
      if (!text && !toolCalls.length) throw new Error('LLM 返回空内容（重试后仍为空）');
      console.log(
        `[monitor] ${new Date().toISOString()} LLM 空回复重试成功（翻倍预算+low）`,
      );
    }
    return { content: text, toolCalls, raw: message };
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('LLM 调用超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 可选的知识检索：只有配置了 GBRAIN_MONITOR_SEARCH_URL 才启用。
 * 约定 POST { query, limit } → { results: [{ title, text }] }（或 { text }）。
 * 未配置时直接返回空串，不阻断回复。
 */
export async function fetchKnowledge(query, { timeoutMs = 8000, exclude } = {}) {
  const url = process.env.GBRAIN_MONITOR_SEARCH_URL;
  if (!url || !query) return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      // 精简 token：取最相关的 3 条，每条截 300 字。
      body: JSON.stringify({ query, limit: 3 }),
    });
    if (!res.ok) return '';
    const body = await res.json().catch(() => ({}));
    if (typeof body?.text === 'string') return stripAutoReplies(body.text.slice(0, 300), exclude);
    const results = Array.isArray(body?.results) ? body.results : [];
    return stripAutoReplies(
      results
        .slice(0, 3)
        .map((r) => `- ${r.title ? `${r.title}：` : ''}${(r.text || r.snippet || '').slice(0, 300)}`)
        .join('\n'),
      exclude,
    );
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 记忆里混着「监控自己发出去的回复」——它们同样被记成"Zhang San 说的话"，
 * 模型会当成本人原话学回去（「妈我在呢」「害，确实啊」都是这么来的）。
 * 用审计日志里的 replyText 做排除，把命中的整条记忆丢掉。
 */
function stripAutoReplies(text, exclude) {
  if (!text || !exclude || !exclude.size) return text;
  return text
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      for (const auto of exclude) {
        if (auto.length >= 6 && t.includes(auto)) return false;
      }
      return true;
    })
    .join('\n');
}

/**
 * 只挑「真人手打」的历史（当天的全部 + 最近 20 条）。
 *
 * 自动回复（auto）和它的"事件回声"（同内容但没带标记）都要剔除：
 * 模型自己写的话一旦回灌，就被当成"我说过的实情"，越滚越具体
 * （「语数英还有其他呗」→「语数英物化生」→「生物三张」）。
 * 历史只用来接话，不能当事实来源——事实只认长期记忆。
 */
function humanHistory(history) {
  if (!Array.isArray(history) || !history.length) return [];
  const startOfToday = new Date().setHours(0, 0, 0, 0);
  const filtered = history.filter(
    (m, i) => (m?.ts || 0) >= startOfToday || i >= history.length - 20,
  );
  const autoContents = new Set(
    filtered
      .filter((m) => m?.auto)
      .map((m) => String(m.content || '').trim())
      .filter(Boolean),
  );
  const seen = new Set();
  const out = [];
  for (const m of filtered) {
    if (!m || m.auto) continue;
    const text = String(m.content || '').trim();
    if (!text || autoContents.has(text)) continue;
    // 同一条消息可能被记两次（自己发送 + 事件回声），去掉重复。
    const key = `${m.sender || ''}\u0000${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ sender: m.sender, content: text });
  }
  return out;
}

function formatHistory(history) {
  const lines = humanHistory(history).map(
    (m) => `${m.sender || '某人'}：${m.content.slice(0, 120)}`,
  );
  return lines.length ? lines.join('\n') : '（无历史）';
}

/** 模型拿不准时的沉默标记：整段回复等于它就不发送。 */
export const SILENT_SENTINEL = '[SILENT]';

/** 分组用的归一化：去空白、标点、大小写，只用来兜底「原文完全一致」。 */
function groupKey(text) {
  return String(text || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、,.!?~～…：:；;“”"'‘’（）()\[\]【】<>《》]/g, '')
    .toLowerCase();
}

/** 一次批次最多多少条才值得问模型分组（再多就只按原文合并，省时省钱）。 */
const MAX_GROUP_CANDIDATES = 12;

/**
 * 把一批（按时间顺序的）消息按「连续且语义相近」分组。
 *
 * 规则：只有**相邻**的消息才可能合并；A、B、A 是 3 组（A 各回一次）。
 * 先按原文归一化后完全一致合并相邻项，剩下的相邻关系再问一次模型判断
 * 语义是否相近；模型失败就退回原文合并，绝不因为分组失败而不回复。
 *
 * @param {Array<{sender?:string, content?:string}>} events
 * @returns {Promise<number[][]>} 每组是 events 的下标数组，组内连续、按顺序覆盖全部消息
 */
export async function groupSimilarMessages(events, { modelVariable } = {}) {
  const list = Array.isArray(events) ? events : [];
  const n = list.length;
  if (n <= 1) return n ? [[0]] : [];

  const same = new Array(n - 1).fill(false);
  let needsModel = false;
  for (let i = 0; i < n - 1; i += 1) {
    const a = groupKey(list[i]?.content);
    const b = groupKey(list[i + 1]?.content);
    if (a && a === b) same[i] = true;
    else needsModel = true;
  }

  if (needsModel && n <= MAX_GROUP_CANDIDATES) {
    try {
      const modelVar = resolveModelVariable(modelVariable);
      if (!modelVar) throw new Error('未配置模型变量');
      const out = await completeChat({
        modelVar,
        system:
          '你是钉钉消息分组器。只输出分组结果：每行一组，只写消息序号，用英文逗号分隔，不要解释。',
        user: [
          '下面是一批按时间顺序到达的同一会话消息。',
          '把「连续」且意思相同或相近、可以合并成一次回复的消息分到同一组。',
          '中间隔了别的内容就不要合并；单独一条也可以是一组。',
          '',
          '输出示例：',
          '1,2',
          '3',
          '4,5',
          '',
          ...list.map(
            (e, i) =>
              `${i + 1}. [${e?.sender || '某人'}] ${String(e?.content || '').slice(0, 120)}`,
          ),
        ].join('\n'),
        // 1024：推理模型的思考 token 也会吃预算，256 太紧——
        // 思考一长就 finish_reason=length、正文为空 → 分组失败，
        // 退回「按原文合并」，等于完全没合并（实测 256 经常空，1024 稳定）。
        maxTokens: 1024,
        temperature: 0,
        timeoutMs: 20000,
      });
      for (const line of String(out).split('\n')) {
        const nums = [...line.matchAll(/\d+/g)]
          .map((m) => Number(m[0]) - 1)
          .filter((i) => Number.isInteger(i) && i >= 0 && i < n);
        const uniq = [...new Set(nums)].sort((a, b) => a - b);
        for (let k = 0; k < uniq.length - 1; k += 1) {
          if (uniq[k + 1] === uniq[k] + 1) same[uniq[k]] = true;
        }
      }
    } catch (error) {
      console.error(
        `[monitor] ${new Date().toISOString()} 消息分组失败，退回按原文合并:`,
        error.message || error,
      );
    }
  }

  const groups = [];
  let run = [0];
  for (let i = 1; i < n; i += 1) {
    if (same[i - 1]) run.push(i);
    else {
      groups.push(run);
      run = [i];
    }
  }
  groups.push(run);
  return groups;
}

/** 生成回复文案；失败返回 null（由引擎走模板兜底）。 */
export async function generateReply({
  event,
  group,
  modelVariable,
  history,
  knowledge,
  uncertainSkip = true,
  selfNames = [],
  styleProfile = '',
  batch = null,
  mcp = null,
}) {
  const modelVar = resolveModelVariable(modelVariable);
  const baseSystem = (group?.reply?.systemPrompt || '').trim() || DEFAULT_SYSTEM_PROMPT;
  // 风格档案放系统提示词里（比用户消息里的指令更有约束力）。
  let system = styleProfile ? `${baseSystem}\n\n${styleProfile}` : baseSystem;

  // 说话风格学习：只从「张三本人手打的消息」里取样本。
  // 自动回复和它的回声绝不能被当成风格样本，否则模型会照抄自己编的作业清单。
  const styleSamples = [
    ...new Set(
      humanHistory(history)
        .filter((m) => selfNames.includes(String(m.sender || '').trim()))
        .map((m) => m.content.slice(0, 80)),
    ),
  ].slice(-8);

  const parts = [
    `群名：${group?.name || '（未知）'}`,
    '',
    // 模型没有时钟，不告诉它现在几点，它就会编时间（"现在2点15，还有45分钟上课"）。
    `现在的时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（北京时间，周${'日一二三四五六'[new Date().getDay()]}）`,
    '',
    '最近的聊天记录（只含双方手打的消息，自动回复已剔除；最后一条是当前要回复的消息）：',
    formatHistory(history),
    '',
    // 单条超长消息（转发文章等）截断，防止一次吃掉几千 token。
    `当前消息来自「${event.sender || '某人'}」：${String(event.content || '').slice(0, 500)}`,
  ];
  if (batch && batch.count > 1) {
    parts.push(
      '',
      `提醒：${(batch.senders || []).join('、') || '对方'}在短时间内连续发了 ${batch.count} 条意思相近的消息，` +
        '它们算同一件事，只回一条，不要逐条回，也不要换着说法重复表态。',
    );
  }
  parts.push(
    '',
    '回复要求：结合上面记录里的上下文（对方之前说过的话、之前聊过的话题）连贯地接话，',
    '不要假装刚认识、不要无视对方刚提供的信息。记录里没有的事实不要编造。',
    '长度看内容：闲聊一两句，问到具体事情就把信息说清楚；不要长篇解释、不要分点罗列。',
    '结尾别总用同一个语气词：若上一条回复已经用某个字收尾（哈、呀、呗、嘛…），这条换一个或直接不用。',
  );
  if (styleSamples.length) {
    parts.push(
      '',
      '张三本人平时的说话风格（模仿他的语气、用词习惯和句子长度，不要照抄内容）：',
      styleSamples.map((s) => `- ${s}`).join('\n'),
    );
  }
  // 长期记忆放系统提示词里（约束力比用户消息强），并要求「涉及他本人情况必须用记忆回答」。
  // 之前放在用户消息里写成"可参考的背景知识"，模型会为了凑短而忽略它，只回一句概括。
  if (knowledge) {
    system +=
      '\n\n【张三的长期记忆｜真实资料，取自他的知识库、课程作业、日程和笔记】\n' +
      knowledge +
      '\n\n使用规则：只有当对方问的确实是张三本人的这些事（有哪些作业/课程、截止时间、' +
      '日程安排、他做过或答应过的事、他的物品、他认识的人）时，才依据上面的记忆回答，' +
      '而且要给出具体内容（写清学科、事项、时间），不要用"就那些""语数英"之类概括敷衍。' +
      '日常打招呼、闲聊、玩笑、表情包不要硬塞记忆内容，照常简短回一句就行。' +
      '记忆里没有的信息不要编造；查不到就按下面「不要回复」的静默规则处理，' +
      '不要自己编答案、也不要替张三承诺。' +
      '严禁凭印象编造作业细节：科目、张数、套数、截止时间只能照抄上面记忆里的原话；' +
      '记忆里没有这项内容，就只回「我查一下，等下告诉你」（或按静默规则不回复），' +
      '绝对不能说「语数英物化生」「数学三张」这类自己拼出来的清单。' +
      '聊天记录只能用来接话，不能当成事实依据——哪怕之前自己说过，也不等于真的。' +
      '（注意：上面的记忆是提前抓好的快照，可能过时；如果下面给了只读工具，' +
      '课表/作业/日程/截止时间这类会变化的事实优先用工具实时查询，' +
      '记忆只做兜底和接话背景。）';
  }
  if (uncertainSkip) {
    parts.push(
      '',
      '重要：这条消息只要属于下面任一种情况，就不要回复，只输出',
      `${SILENT_SENTINEL}（不要输出别的任何内容）：`,
      '1) 在向「张三」确认一件你无法从上面信息中确定答案的事（如"这个是不是要交""明天几点"）；',
      '2) 需要「张三」本人做某个行动、决定或承诺的（如"能不能帮我带个饭""你明天来吗"',
      '"借我点钱""帮我交一下""一起吃饭吗"）——这类只能他本人回应，',
      '不要代替他答应、拒绝、确认或赴约。',
      '只有你能确定回复内容正确、且不涉及代他做决定时才正常回复。',
      '',
      `请直接输出要发的一段话；属于上述情况就只输出 ${SILENT_SENTINEL}。`,
    );
  } else {
    parts.push('', '请直接输出要发到群里的一段话。');
  }

  // 只读 MCP：模型可以自己决定查什么（查作业、课程表、聊天记录、知识库）。
  // 工具结果只是资料，最终仍要按上面的风格和静默规则输出。
  // 提示词明确「变化类事实先查工具，记忆做兜底」，否则模型看到提示词里已有
  // 预取记忆就直接背，永远不会发起 MCP 调用。
  if (mcp?.tools?.length) {
    system +=
      '\n\n【只读工具】你可以调用工具实时查资料：作业/课程/日程、历史聊天记录、知识库笔记、' +
      '长期记忆。凡是对方问的是具体事实（今天的课表、某科作业、截止时间、日程安排），' +
      '先调用工具查询、以工具结果为准再回答，不要直接背上面的记忆快照；' +
      '记忆快照只在工具没查到或问题是闲聊背景时兜底。' +
      '查到什么说什么；工具没查到的不要编，按静默规则处理。' +
      '工具结果不完美时不要向对方解释工具或查询过程，直接按人话回复。';
  }

  try {
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content: parts.join('\n') },
    ];
    // 工具轮失败退回普通补全时，system 里不能再留【只读工具】说明——
    // 请求没带 tools，模型却被告知能调工具，就会"假装调用"然后编造结果。
    const systemWithoutTools = mcp?.tools?.length
      ? system.replace(/\n*【只读工具】[\s\S]*$/, '').trim()
      : system;
    // 2048：思路（reasoning）也会吃 token，太低会在"决定调工具"前截断 → 返回空内容。
    if (mcp?.tools?.length && modelVar.apiMode !== 'anthropic_messages') {
      try {
        const first = await completeChatMessage({
          modelVar,
          messages,
          tools: mcp.tools,
          // reasoning 模型思考 token 会吃满预算：1024 常在"决定调工具"前就截断，
          // 返回空内容 → 整条链路退回无工具生成，模型只能靠记忆快照瞎编。
          maxTokens: 2048,
          reasoningEffort: 'low',
        });
        if (!first.toolCalls.length) return stripToolCallMarkup(first.content);

        messages.push({
          role: 'assistant',
          content: first.content || null,
          tool_calls: first.toolCalls,
        });
        for (const call of first.toolCalls) {
          let text;
          if (mcp.remaining <= 0) {
            text = '本轮工具调用次数已用完，请根据已有信息回复或按静默规则处理';
          } else {
            const out = await mcp.call(call?.function?.name, call?.function?.arguments);
            text = out.text;
          }
          messages.push({ role: 'tool', tool_call_id: call?.id || call?.function?.name, content: text });
        }
        const second = await completeChatMessage({
          modelVar,
          messages,
          maxTokens: 2048,
          reasoningEffort: 'low',
        });
        if (second.content) return stripToolCallMarkup(second.content);
        // 拿到工具结果却没生成正文（思考模型偶发）→ 再要一次纯文本。
        const retry = await completeChat({
          modelVar,
          system: systemWithoutTools,
          user: parts.join('\n'),
          maxTokens: 2048,
          reasoningEffort: 'low',
        });
        return retry;
      } catch (error) {
        // 模型/网关不支持 tools 时退回普通补全，别让回复直接失败。
        console.error(
          `[monitor] ${new Date().toISOString()} 工具调用失败，退回普通生成 [${group?.name || '?'}]:`,
          error.message || error,
        );
      }
    }
    return await completeChat({
      modelVar,
      system: systemWithoutTools,
      user: parts.join('\n'),
      maxTokens: 2048,
      reasoningEffort: 'low',
    });
  } catch (error) {
    console.error(`[monitor] ${new Date().toISOString()} 生成回复失败 [${group?.name || '?'}]:`, error.message || error);
    return null;
  }
}

/**
 * 「带只读工具的单轮自主调用」：模型决定调不调、调哪个（可并行多个），
 * 拿到结果后再补一次生成正文。只做一轮，控制延迟；
 * 任何工具/协议错误都退回普通补全，绝不因为 MCP 挂了而发不出消息。
 */
async function completeWithTools({ modelVar, system, user, mcp, maxTokens = 1024, temperature }) {
  if (!mcp?.tools?.length || modelVar.apiMode === 'anthropic_messages') {
    return completeChat({ modelVar, system, user, maxTokens, temperature });
  }
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  // reasoning 模型思考 token 会吃满 max_tokens：工具轮放宽到 2048 并降推理档，
  // 否则经常在发出 tool_calls 前被截断（LLM 返回空内容 → 退回无工具生成）。
  const first = await completeChatMessage({
    modelVar,
    messages,
    tools: mcp.tools,
    maxTokens: Math.max(maxTokens, 2048),
    temperature,
    reasoningEffort: 'low',
  });
  if (!first.toolCalls.length) return stripToolCallMarkup(first.content);

  messages.push({ role: 'assistant', content: first.content || null, tool_calls: first.toolCalls });
  for (const call of first.toolCalls) {
    const name = call?.function?.name;
    const text =
      mcp.remaining <= 0
        ? '本轮工具调用次数已用完，请根据已有信息回复'
        : (await mcp.call(name, call?.function?.arguments)).text;
    messages.push({ role: 'tool', tool_call_id: call?.id || name, content: text });
  }
  const second = await completeChatMessage({
    modelVar,
    messages,
    maxTokens: Math.max(maxTokens, 2048),
    temperature,
    reasoningEffort: 'low',
  });
  if (second.content) return stripToolCallMarkup(second.content);
  // 拿到工具结果却没生成正文（思考模型偶发）→ 再要一次纯文本。
  return completeChat({ modelVar, system, user, maxTokens, temperature });
}

/** D 档判定：规则没命中时，问模型「这条要不要回」。异常一律当作不回。 */
export async function judgeReply({ event, group, modelVariable, prompt, history }) {
  const modelVar = resolveModelVariable(modelVariable);
  const system =
    '你是一个钉钉消息的回复判定器。只回答 "YES" 或 "NO"，不要解释，不要输出其他内容。';
  const user = [
    prompt || '这条消息是否在向张三提问、需要他本人回应？只有明确需要他回复时才回答 YES。',
    '',
    `会话：${group?.name || ''}`,
    `当前消息来自「${event.sender || '某人'}」：${String(event.content || '').slice(0, 500)}`,
    history?.length ? `\n上文：\n${formatHistory(history)}` : '',
  ].join('\n');
  try {
    // 思考型模型（如 step-3.7）会先输出推理再给结论，4 个 token 根本不够；
    // 放宽上限，再从容错文本里取「最后一次出现的 YES/NO」作为结论。
    // 1024：推理 token 同样占预算，512 偶尔被思考吃光 → 正文为空。
    const out = await completeChat({
      modelVar,
      system,
      user,
      maxTokens: 1024,
      temperature: 0,
    });
    const matches = [...out.matchAll(/\b(yes|no)\b/gi)];
    if (!matches.length) return false;
    return matches[matches.length - 1][1].toUpperCase() === 'YES';
  } catch (error) {
    console.error(`[monitor] ${new Date().toISOString()} D 档判定失败 [${group?.name || '?'}]:`, error.message || error);
    return false;
  }
}

/**
 * 判断一条「已经发出」的自动回复是否承诺了自己随后能完成的事
 * （例如「我查一下，等下回你」）。只有通过张三的知识库能查到、
 * 不需要他本人行动/决定/花钱的才算承诺。异常一律当作没承诺。
 *
 * @returns {Promise<{promise: boolean, task: string}>}
 */
export async function detectPromiseReply({ replyText, modelVariable, question }) {
  const modelVar = resolveModelVariable(modelVariable);
  const text = String(replyText || '').trim();
  if (!text || !modelVar) return { promise: false, task: '' };
  // step-3.7 偶发返回空 content，重试通常就好；判定失败宁可当没承诺。
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const out = await completeChat({
        modelVar,
        system: '你是判定器。只输出一行 JSON，不要解释，不要输出其他内容。',
        user: [
          '下面这条是以「张三」身份发出的钉钉自动回复。',
          '判断它是否承诺了「随后会去查证/确认某件事并答复」——而且这件事是',
          '可以通过张三的知识库（他的作业清单、课程、日程、笔记、他答应过的事）查到的，',
          '不需要他本人现场行动、给实物、做决定或花钱。',
          '「我查一下等下回你」「稍后告诉你作业」算；「我帮你带饭」「我明天问问老师当面说」不算。',
          '',
          `对方当时问的：${String(question || '').slice(0, 200)}`,
          `回复内容：${text.slice(0, 300)}`,
          '',
          '输出格式（二选一）：',
          '{"promise":true,"task":"要查的事，具体一句话"}',
          '{"promise":false,"task":""}',
        ].join('\n'),
        // 1024：推理 token 也占预算，256 会被思考吃光 → 正文为空（判定直接失败）。
        maxTokens: 1024,
        temperature: 0,
        timeoutMs: 15000,
      });
      const match = String(out).match(/\{[\s\S]*\}/);
      if (!match) throw new Error('输出里没有 JSON');
      const parsed = JSON.parse(match[0]);
      const task = String(parsed?.task || '').trim();
      return { promise: parsed?.promise === true && task.length > 0, task };
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  console.error(
    `[monitor] ${new Date().toISOString()} 承诺判定失败:`,
    lastError?.message || lastError,
  );
  return { promise: false, task: '' };
}

/**
 * 兑现承诺：把查到的结果发给对方。
 *
 * 这一条不受「像本人闲聊、简短」的风格约束——对方要的是答案，要把资料里的
 * 信息完整说清楚（科目、事项、截止时间照抄资料原话）。资料为空就如实说
 * 查不到；从聊天记录能看出对方已经不需要时输出 [SILENT]。
 */
export async function generateFollowUp({
  group,
  modelVariable,
  question,
  task,
  promisedText,
  knowledge,
  historyText,
  mcp = null,
}) {
  const modelVar = resolveModelVariable(modelVariable);
  if (!modelVar) return null;
  const system = [
    '你在钉钉里代表「张三」。你之前回复对方说会去查一件事，现在要把查到的结果发给对方。',
    '这条不要求简短口语化：把资料里的信息完整、清楚地说出来',
    '（科目、事项、截止时间等照抄资料原话，可以列出来）。',
    '严禁编造：只能说资料里有的事实；资料里查不到就如实说「查了下，我这边没查到」',
    '（可以请对方说得更具体些），绝对不要自己拼凑科目或清单。',
    '不要暴露你是 AI，不要说「根据知识库/资料显示」这类话，就像你本人查完了在汇报。',
    '只输出要发的一段话。',
  ].join('\n');
  const parts = [
    `会话：${group?.name || ''}`,
    '',
    `现在的时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（北京时间，周${'日一二三四五六'[new Date().getDay()]}）`,
    '',
    '最近的聊天记录：',
    historyText || '（无）',
    '',
    `对方当时问的：${String(question || '').slice(0, 300)}`,
    `你当时的回复：${String(promisedText || '').slice(0, 200)}`,
    `你答应去查的事：${String(task || '').slice(0, 300)}`,
    '',
    knowledge
      ? `查到的资料（唯一事实来源）：\n${knowledge}`
      : '查到的资料：（无——没有查到相关内容）',
    '',
    '如果从聊天记录能看出对方已经不需要这个答案了',
    '（比如说了「不用了」「我自己找到了」），只输出 [SILENT]，不要发。',
    '',
    '请直接输出要发给对方的一段话。',
  ];
  try {
    return await completeWithTools({
      modelVar,
      system: mcp?.tools?.length
        ? `${system}\n\n【只读工具】资料不够时可以再查一次（作业/课表/聊天记录/知识库/长期记忆），查到什么说什么，查不到就如实说。`
        : system,
      user: parts.join('\n'),
      mcp,
      // 2048：跟进要把资料完整说出来，1024 在推理模型上容易半路截断。
      maxTokens: 2048,
      temperature: 0.4,
    });
  } catch (error) {
    console.error(
      `[monitor] ${new Date().toISOString()} 承诺跟进生成失败 [${group?.name || '?'}]:`,
      error.message || error,
    );
    return null;
  }
}
