/**
 * lib/monitor/settings.js — 钉钉群监视的配置存储。
 *
 * 落在 <vault>/.workdash/dingtalk-monitor.json（点路径：索引器与 gbrain sync 都跳过，
 * 配置永不变成大脑内容）。与 lib/fetch/settings.js 同一套模式：默认值 → 保存的覆写覆盖它，
 * 缺文件是正常情况而非错误，损坏文件通过 readError 上报而不是静默重置。
 *
 * 刻意保持"纯 node"（只用 node: 内置模块，不 import @/lib/*）：常驻服务
 * (services/dingtalk-monitor) 与 Next API 路由要用同一份归一化逻辑，服务侧没有
 * Next 的路径别名。
 *
 * 每群存**完整**的四块策略（decision/reply/timing/limits），而不是只存 diff：
 * 卡片直接编辑生效值，defaults 只负责给"新建的群"预填。这样运行时无需再做合并，
 * 也不会出现"改了默认值把老群悄悄改掉"的意外。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export const SETTINGS_RELATIVE_PATH = '.workdash/dingtalk-monitor.json';
export const STATE_RELATIVE_PATH = '.workdash/dingtalk-monitor-state.json';
export const AUDIT_RELATIVE_PATH = '.workdash/dingtalk-monitor-audit.jsonl';
export const HISTORY_RELATIVE_PATH = '.workdash/dingtalk-monitor-history.json';

export const RULE_TYPES = ['keyword', 'at_me', 'all'];
export const DECISION_MODES = ['rules', 'llm', 'rules_then_llm'];
export const REPLY_MODES = ['llm', 'template'];
export const TIMING_MODES = ['immediate', 'delayed'];

/** 回复上限与延迟的取值边界（UI 与服务共用，防止一个笔误把服务卡死）。 */
export const LIMIT_BOUNDS = {
  maxPerHour: { min: 0, max: 600, label: '每小时回复上限' },
  maxPerDay: { min: 0, max: 5000, label: '每天回复上限' },
};
export const DELAY_BOUNDS = { min: 0, max: 3600, label: '延迟秒数' };
export const CONTEXT_BOUNDS = { min: 0, max: 200, label: '参考历史条数' };

export const DEFAULT_SELF_NAMES = ['张三', 'Zhang San', '张三 Zhang San'];

/**
 * 只读 MCP 工具源。回复前由模型**自主**决定要不要查、查什么（agentic 调用），
 * 不再由代码拼检索词。
 *
 * - gbrain: 宿主机上的第二个 gbrain serve 实例（--bind 127.0.0.1 --port 3132），
 *   用 read 作用域 token（写工具会被服务端 insufficient_scope 拒绝）。
 * - workdash: 本仓库自己的 /api/mcp，只放开只读工具。
 *
 * `allow` 是**工具白名单**：不在名单里的工具连 tools/list 都不会交给模型。
 * 留空表示「服务端标注 readOnlyHint:true 的都放开」——gbrain 有上百个只读工具，
 * 全放开会让每次请求多背几千 token，所以默认也给了精简名单。
 */
export const DEFAULT_MCP_SERVERS = [
  {
    id: 'gbrain',
    name: 'GBrain 记忆',
    url: 'http://host.docker.internal:3132/mcp',
    tokenEnv: 'GBRAIN_MCP_TOKEN',
    authHeader: 'Authorization',
    authPrefix: 'Bearer ',
    enabled: true,
    allow: ['search', 'get_page', 'entity', 'recall'],
  },
  {
    id: 'workdash',
    name: 'WorkDash',
    url: 'http://workdash:3001/api/mcp',
    tokenEnv: 'WORKDASH_MCP_TOKEN',
    authHeader: 'x-hermes-session-token',
    authPrefix: '',
    enabled: true,
    allow: [
      'vault_search_notes',
      'dingtalk_search_messages',
      'yungu_list_tasks',
      'yungu_get_schedule',
    ],
  },
];

export const MCP_BOUNDS = {
  maxCalls: { min: 1, max: 8 },
  timeoutMs: { min: 1000, max: 20000 },
  maxServers: 8,
  maxAllow: 40,
};
/** 正文里出现这些片段的发送人按"机器人"处理，回环保护会跳过。 */
export const DEFAULT_BOT_HINTS = ['机器人', '助手', 'bot', 'Robot', '小秘书'];

/**
 * 张三的说话风格档案。
 * 数据来源：482 条**真人消息**（GBrain 钉钉页里标注为本人发的 597 条中，
 * 剔除了 115 条监控自己发的自动回复——那些带「害」「呗」的话其实都是 AI 写的，
 * 曾被误当成本人风格，必须继续按审计日志过滤，别再混进统计）。
 * 实测：长度中位 7 字、25 分位 4、75 分位 14；48% ≤6 字、42% 在 7~30 字、10% >30 字；
 * 表情几乎只用钉钉方括号表情。
 */
export const DEFAULT_STYLE_PROFILE = [
  '张三的说话风格（模仿他的语气和习惯，别生硬套模板）：',
  '- 长度不一刀切：问候、确认、吐槽就几个字（"嗯""好""不去""我去""好吧"）；',
  '  对方问具体事情、需要说明或讨论时，正常说一两句（20~40 字）把事说清楚。',
  '- 常用口语：嗯、哦、好、OK、是的、好吧、不去、我嘞个豆、我去、emmm、吓哭了、我都没看消息。',
  '- 不要凭空加语气词收尾（"呗""害""啊这"这类他基本不用，别硬加）。',
  '- 表情：偶尔一个钉钉表情（[傻笑][发呆][Sob] 这种），很少用 emoji，最多一个。',
  '- 基本不用句号，问号感叹号也少；说话直接，不客套。',
  '- 不要客服腔（"已收到您的消息，稍后回复"）、不要分点罗列、不要书面语。',
  '- 不要凭空称呼对方（别叫"妈""爸""老师""哥"之类），除非当前聊天记录里他本人就是这么叫的。',
].join('\n');

// 规则/正则的安全上限：一个过长的 pattern 会让每条消息的判定变慢。
const MAX_PATTERN_LENGTH = 500;
const ALLOWED_REGEX_FLAGS = ['i', 'm', 's', 'u'];

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, { min, max }, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 解析 vault 根目录：显式 env 优先，其次 VAULT_PATH。两者都没有则无法定位配置。 */
export function vaultDir() {
  const explicit = process.env.MONITOR_VAULT_PATH || process.env.VAULT_PATH;
  return explicit ? path.resolve(explicit) : null;
}

/** 配置文件的绝对路径；也可用 MONITOR_CONFIG_PATH 直接指定文件。 */
export function settingsPath() {
  if (process.env.MONITOR_CONFIG_PATH) {
    return path.resolve(process.env.MONITOR_CONFIG_PATH);
  }
  const dir = vaultDir();
  return dir ? path.join(dir, SETTINGS_RELATIVE_PATH) : null;
}

export function statePath() {
  const dir = vaultDir();
  return dir ? path.join(dir, STATE_RELATIVE_PATH) : null;
}

export function auditPath() {
  const dir = vaultDir();
  return dir ? path.join(dir, AUDIT_RELATIVE_PATH) : null;
}

export function historyPath() {
  const dir = vaultDir();
  return dir ? path.join(dir, HISTORY_RELATIVE_PATH) : null;
}

// ─────────────────────────── 规则 ───────────────────────────

/** 归一化单条判定规则；返回 null 表示这条规则不合法、应丢弃。 */
export function normalizeRule(input) {
  if (!isRecord(input)) return null;
  const type = String(input.type || '').trim();
  if (!RULE_TYPES.includes(type)) return null;

  if (type === 'keyword') {
    const pattern = String(input.pattern ?? '').slice(0, MAX_PATTERN_LENGTH);
    const flags = String(input.flags || 'i')
      .split('')
      .filter((f) => ALLOWED_REGEX_FLAGS.includes(f))
      .filter((f, i, arr) => arr.indexOf(f) === i)
      .join('');
    // 无效规则保留并打上 invalid 标记（UI 会红字提示），而不是静默丢弃——
    // 否则用户输入了非法正则，一保存关键词就"凭空消失"，无从排查。
    if (!pattern) {
      return { type, pattern: '', flags, invalid: true, invalidReason: '关键词为空' };
    }
    try {
      // 提前编译一次，坏正则在建规则时就标出来，而不是等每条消息抛错。
      new RegExp(pattern, flags);
    } catch {
      return { type, pattern, flags, invalid: true, invalidReason: '正则语法错误' };
    }
    return { type, pattern, flags };
  }

  if (type === 'at_me') {
    const names = Array.isArray(input.names)
      ? input.names
          .map((n) => String(n).trim())
          .filter(Boolean)
          .slice(0, 20)
      : [];
    return { type, names };
  }

  // all
  return { type: 'all' };
}

function normalizeRules(input) {
  if (!Array.isArray(input)) return [];
  return input.map(normalizeRule).filter(Boolean).slice(0, 50);
}

function normalizeLlmJudge(input) {
  const src = isRecord(input) ? input : {};
  return {
    enabled: Boolean(src.enabled),
    prompt: String(src.prompt || '').slice(0, 2000),
  };
}

export function blankDecision() {
  return {
    mode: 'rules',
    requireAll: false,
    rules: [{ type: 'at_me', names: [] }],
    llmJudge: { enabled: false, prompt: '' },
  };
}

export function normalizeDecision(input, fallback) {
  const base = fallback || blankDecision();
  const src = isRecord(input) ? input : {};
  const mode = DECISION_MODES.includes(src.mode) ? src.mode : base.mode;
  return {
    mode,
    requireAll:
      src.requireAll === undefined ? base.requireAll : Boolean(src.requireAll),
    rules:
      input && 'rules' in src ? normalizeRules(src.rules) : base.rules.slice(),
    llmJudge: normalizeLlmJudge(
      src.llmJudge === undefined ? base.llmJudge : src.llmJudge,
    ),
  };
}

// ─────────────────────────── 回复 ───────────────────────────

export function blankReply() {
  return {
    mode: 'llm',
    template: '【自动回复】{sender} 你好，已收到你的消息，稍后回复你～',
    useKnowledge: false,
    maxContextMessages: 30,
    systemPrompt: '',
    fallbackTemplate: '【自动回复】{sender} 你好，已收到你的消息，稍后回复你～',
  };
}

export function normalizeReply(input, fallback) {
  const base = fallback || blankReply();
  const src = isRecord(input) ? input : {};
  const mode = REPLY_MODES.includes(src.mode) ? src.mode : base.mode;
  return {
    mode,
    template: String(
      src.template === undefined ? base.template : src.template,
    ).slice(0, 2000),
    useKnowledge:
      src.useKnowledge === undefined
        ? base.useKnowledge
        : Boolean(src.useKnowledge),
    maxContextMessages: clampInt(
      src.maxContextMessages === undefined
        ? base.maxContextMessages
        : src.maxContextMessages,
      CONTEXT_BOUNDS,
      base.maxContextMessages,
    ),
    systemPrompt: String(
      src.systemPrompt === undefined ? base.systemPrompt : src.systemPrompt,
    ).slice(0, 4000),
    fallbackTemplate: String(
      src.fallbackTemplate === undefined
        ? base.fallbackTemplate
        : src.fallbackTemplate,
    ).slice(0, 2000),
  };
}

// ─────────────────────────── 时机 / 限流 ───────────────────────────

export function blankTiming() {
  return { mode: 'immediate', delaySeconds: 0 };
}

export function normalizeTiming(input, fallback) {
  const base = fallback || blankTiming();
  const src = isRecord(input) ? input : {};
  const mode = TIMING_MODES.includes(src.mode) ? src.mode : base.mode;
  return {
    mode,
    delaySeconds: clampInt(
      src.delaySeconds === undefined ? base.delaySeconds : src.delaySeconds,
      DELAY_BOUNDS,
      base.delaySeconds,
    ),
  };
}

export function blankLimits() {
  return { maxPerHour: 10, maxPerDay: 50 };
}

export function normalizeLimits(input, fallback) {
  const base = fallback || blankLimits();
  const src = isRecord(input) ? input : {};
  return {
    maxPerHour: clampInt(
      src.maxPerHour === undefined ? base.maxPerHour : src.maxPerHour,
      LIMIT_BOUNDS.maxPerHour,
      base.maxPerHour,
    ),
    maxPerDay: clampInt(
      src.maxPerDay === undefined ? base.maxPerDay : src.maxPerDay,
      LIMIT_BOUNDS.maxPerDay,
      base.maxPerDay,
    ),
  };
}

// ─────────────────────────── 群 ───────────────────────────

export function blankGroup(id, name, defaults) {
  return {
    id: String(id),
    name: String(name || ''),
    enabled: true,
    decision: normalizeDecision(undefined, defaults?.decision),
    reply: normalizeReply(undefined, defaults?.reply),
    timing: normalizeTiming(undefined, defaults?.timing),
    limits: normalizeLimits(undefined, defaults?.limits),
  };
}

export function normalizeGroup(input, defaults) {
  if (!isRecord(input)) return null;
  const id = String(input.id || '').trim();
  // openConversationId 形如 cid...==；只做保守校验，拒绝明显非法的值。
  if (!id || id.length > 200 || /[\u0000-\u001f]/.test(id)) return null;
  // type: 'group' | 'single'。旧配置可能没有该字段，原样保留（服务端遇到
  // 未知类型会把群聊/单聊消费者都拉起来，宁可多收不漏收）。
  const type = input.type === 'single' || input.type === 'group' ? input.type : null;
  return {
    id,
    name: String(input.name || '').slice(0, 200),
    ...(type ? { type } : {}),
    enabled: input.enabled === undefined ? true : Boolean(input.enabled),
    decision: normalizeDecision(input.decision, defaults?.decision),
    reply: normalizeReply(input.reply, defaults?.reply),
    timing: normalizeTiming(input.timing, defaults?.timing),
    limits: normalizeLimits(input.limits, defaults?.limits),
  };
}

// ─────────────────────────── 顶层 ───────────────────────────

export function blankSettings() {
  const decision = blankDecision();
  const reply = blankReply();
  const timing = blankTiming();
  const limits = blankLimits();
  return {
    version: 1,
    enabled: false,
    // 模型全局一处，复用「模型中枢」(/app/models/models.json) 的变量名；密钥不落监控配置。
    model: { source: 'hub', variable: '' },
    defaults: { decision, reply, timing, limits },
    groups: [],
    global: {
      loopGuard: true,
      selfNames: DEFAULT_SELF_NAMES.slice(),
      botHints: DEFAULT_BOT_HINTS.slice(),
      audit: true,
      // 发送时是否带"AI 发送"角标（保持透明，默认带）。
      aiTag: true,
    },
    updatedAt: null,
  };
}

function normalizeModel(input) {
  const src = isRecord(input) ? input : {};
  return {
    source: 'hub',
    variable: String(src.variable || '').slice(0, 200),
  };
}

function normalizeMcp(input) {
  const src = isRecord(input) ? input : {};
  const serversInput = Array.isArray(src.servers) ? src.servers : DEFAULT_MCP_SERVERS;
  const seen = new Set();
  const servers = [];
  for (const raw of serversInput.slice(0, MCP_BOUNDS.maxServers)) {
    if (!isRecord(raw)) continue;
    const id = String(raw.id || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .slice(0, 24);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const url = String(raw.url || '').trim().slice(0, 500);
    if (!/^https?:\/\//.test(url)) continue;
    const allow = Array.isArray(raw.allow)
      ? raw.allow
          .map((name) => String(name).trim())
          .filter(Boolean)
          .slice(0, MCP_BOUNDS.maxAllow)
      : [];
    servers.push({
      id,
      name: String(raw.name || id).slice(0, 60),
      url,
      tokenEnv: String(raw.tokenEnv || '').slice(0, 80),
      authHeader: String(raw.authHeader || 'Authorization').slice(0, 60),
      authPrefix: raw.authPrefix === undefined ? 'Bearer ' : String(raw.authPrefix).slice(0, 20),
      enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
      allow,
    });
  }
  return {
    // 默认关：先把工具清单和 token 配好再开，避免上线瞬间每条消息都吃 MCP 超时。
    enabled: src.enabled === undefined ? false : Boolean(src.enabled),
    // 只做一轮工具调用（模型可并行选多个），不再二次追问，控制延迟。
    maxCalls: clampInt(src.maxCalls, MCP_BOUNDS.maxCalls, 3),
    timeoutMs: clampInt(src.timeoutMs, MCP_BOUNDS.timeoutMs, 6000),
    servers,
  };
}

function normalizeGlobal(input) {
  const src = isRecord(input) ? input : {};
  const selfNames = Array.isArray(src.selfNames)
    ? src.selfNames
        .map((n) => String(n).trim())
        .filter(Boolean)
        .slice(0, 20)
    : DEFAULT_SELF_NAMES.slice();
  const botHints = Array.isArray(src.botHints)
    ? src.botHints
        .map((n) => String(n).trim())
        .filter(Boolean)
        .slice(0, 20)
    : DEFAULT_BOT_HINTS.slice();
  return {
    // 防 A↔B 死循环的技术必需项，恒开。
    loopGuard: src.loopGuard === undefined ? true : Boolean(src.loopGuard),
    selfNames,
    botHints,
    // 本人行动/承诺类消息不代答：判定为"要回"之后，模型对需要张三本人
    // 行动或表态的请求（帮我带饭、你明天来吗等）选择沉默，不代他答应或拒绝。
    uncertainSkip: src.uncertainSkip === undefined ? true : Boolean(src.uncertainSkip),
    // 说话风格档案：拼进系统提示词，约束模型的语气和长度。
    styleProfile:
      src.styleProfile === undefined
        ? DEFAULT_STYLE_PROFILE
        : String(src.styleProfile || '').slice(0, 3000),
    audit: src.audit === undefined ? true : Boolean(src.audit),
    aiTag: src.aiTag === undefined ? true : Boolean(src.aiTag),
    // 只读 MCP：模型自主决定查不查（agentic），代码不再拼检索词。
    mcp: normalizeMcp(src.mcp),
  };
}

/**
 * 归一化任意输入（已存文件或页面 payload），丢弃不认识的键，防止旧页面写垃圾。
 * @param {unknown} input
 */
export function normalizeSettings(input) {
  const next = blankSettings();
  if (!isRecord(input)) return next;

  next.enabled = Boolean(input.enabled);
  next.model = normalizeModel(input.model);

  const defaults = isRecord(input.defaults) ? input.defaults : {};
  next.defaults = {
    decision: normalizeDecision(defaults.decision, next.defaults.decision),
    reply: normalizeReply(defaults.reply, next.defaults.reply),
    timing: normalizeTiming(defaults.timing, next.defaults.timing),
    limits: normalizeLimits(defaults.limits, next.defaults.limits),
  };

  if (Array.isArray(input.groups)) {
    const seen = new Set();
    for (const raw of input.groups.slice(0, 200)) {
      const group = normalizeGroup(raw, next.defaults);
      if (!group || seen.has(group.id)) continue;
      seen.add(group.id);
      next.groups.push(group);
    }
  }

  next.global = normalizeGlobal(input.global);
  if (typeof input.updatedAt === 'string') next.updatedAt = input.updatedAt;
  return next;
}

/**
 * 已保存的配置覆盖默认值。缺文件是正常情况；读不了/损坏通过 readError 上报。
 */
export async function loadSettings() {
  const file = settingsPath();
  if (!file) {
    return {
      ...blankSettings(),
      storage: null,
      readError: '未配置 VAULT_PATH / MONITOR_CONFIG_PATH，监视配置无法保存',
    };
  }

  let raw = null;
  let readError = null;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') readError = `读取配置失败：${error.message}`;
  }

  let parsed = null;
  if (raw !== null) {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      readError = `配置文件不是合法 JSON（${error.message}），已按默认值运行`;
      parsed = null;
    }
  }

  return {
    ...normalizeSettings(parsed),
    storage: file,
    readError,
    usingDefaults: raw === null,
  };
}

/**
 * 部分更新：只改 patch 里出现的键。原子写入，因为页面可能在服务运行中保存。
 * @param {object} patch
 */
export async function saveSettings(patch) {
  const file = settingsPath();
  if (!file) {
    throw new Error('未配置 VAULT_PATH / MONITOR_CONFIG_PATH，无法保存监视配置');
  }

  const current = await loadSettings();
  const merged = {
    ...current,
    ...(isRecord(patch) ? patch : {}),
    defaults: {
      ...current.defaults,
      ...(isRecord(patch?.defaults) ? patch.defaults : {}),
    },
    global: {
      ...current.global,
      ...(isRecord(patch?.global) ? patch.global : {}),
    },
    groups: Array.isArray(patch?.groups) ? patch.groups : current.groups,
    updatedAt: new Date().toISOString(),
  };
  const next = normalizeSettings(merged);

  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
  return { ...next, storage: file, readError: null };
}
