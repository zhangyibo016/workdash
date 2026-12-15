import fs from 'node:fs';
import path from 'node:path';

// 「模型管理」页的注册表：顶部是全局变量池，下面各系统区只决定「用变量池里的哪一个」。
//
//   variables  —— 全局模型变量池（接口地址 + 密钥 + 协议 + 模型清单）。所有系统共用；
//                 GBrain 按 recipe 归位，Hermes 按变量 id 做 provider 名。
//   gbrain     —— GBrain 各角色引用哪个变量（+可选细分模型）。
//   hermes     —— Hermes 各角色引用哪个变量（+可选细分模型）。
//
// 生效路径：控制台把期望状态落盘到 /app/models/models.json（宿主
// ~/workdash/control-models/models.json），宿主同步器 gbrain-models-ensure
// 每分钟读一次：GBrain 部分写进 GBrain 配置（DB 平面 + ~/.gbrain/env），Hermes
// 部分写进 ~/.hermes/config.yaml（providers + model）与 ~/.hermes/.env。容器里
// 既没有 gbrain 二进制也够不到宿主的 ~/.hermes，所以这里不做任何真正的配置写入，
// 只落盘 + 审计。

const DIR = process.env.MODELS_DIR || '/app/models';
const FILE = path.join(DIR, 'models.json');
const AUDIT = '/srv/log/gbrain-control-audit.log';

// gbrain 角色的分组：控制台按组分块渲染。
export const SLOT_CATEGORIES = [
  { id: 'core', label: '主模型', hint: '对话与兜底，最常被调用' },
  { id: 'tier', label: '推理与快速', hint: '按难度分档：想得深 / 跑得快' },
  { id: 'auto', label: '自动化任务', hint: '子代理与后台流水线自己会调' },
  { id: 'search', label: '检索与多模态', hint: '语义搜索、图片理解、重排序' },
  { id: 'task', label: '单任务细分', hint: '只给某一个后台任务换模型；留空 = 跟随上面的分档与默认模型' },
];

// gbrain 的角色：每个角色绑定一个变量，落点到 gbrain 的具体配置键。
// embedding 不在 SLOTS 里：换嵌入模型必须整体重建向量（gbrain migrate
// embeddings），走下方 EMBED_INFO 的「第 3 区·重建向量索引」。
export const SLOTS = [
  { id: 'default', cat: 'core', label: '默认模型', desc: '未单独指定的场景都用它', gbrain: ['models.default'] },
  { id: 'chat', cat: 'core', label: '对话模型', gbrain: ['models.chat', 'chat_model'] },
  { id: 'reasoning', cat: 'tier', label: '推理模型', gbrain: ['models.tier.reasoning'] },
  { id: 'utility', cat: 'tier', label: '快速/工具', gbrain: ['models.tier.utility'] },
  { id: 'deep', cat: 'tier', label: '深度模型', gbrain: ['models.tier.deep'] },
  { id: 'subagent', cat: 'auto', label: '子代理', gbrain: ['models.tier.subagent', 'models.subagent'] },
  { id: 'expansion', cat: 'auto', label: '查询扩展', gbrain: ['models.expansion', 'expansion_model'] },
  { id: 'facts', cat: 'auto', label: '事实抽取', gbrain: ['facts.extraction_model'] },
  { id: 'dream', cat: 'auto', label: '夜间综合', gbrain: ['models.dream.synthesize'] },
  { id: 'vision', cat: 'search', label: '多模态嵌入', gbrain: ['embedding_multimodal_model'] },
  { id: 'ocr', cat: 'search', label: '图片 OCR', gbrain: ['embedding_image_ocr_model'] },
  { id: 'reranker', cat: 'search', label: '重排序模型', gbrain: ['search.reranker.model'] },

  // ── 单任务细分（cat: task）─────────────────────────────────────────────
  // gbrain 每个后台任务都有自己的配置键（见 gbrain models --json 的 per_task）；
  // 不写就回落到上面的 tier / default，所以「留空 = 跟随主模型」。
  // 全部键都可以 `gbrain config set` 写入（models.* 前缀不在拒绝清单里），
  // 清空槽位时宿主同步器会 `gbrain config unset`，把决定权还给分档。
  { id: 'think', cat: 'task', label: '深度思考 think', desc: 'gbrain think 的综合作答', gbrain: ['models.think'] },
  {
    id: 'standing_questions',
    cat: 'task',
    label: '固定问题作答',
    desc: 'standing questions 的重答（旧键 models.auto_think 已废弃）',
    gbrain: ['models.standing_questions'],
  },
  { id: 'drift', cat: 'task', label: '漂移判官', desc: 'drift 检测的 LLM 判官', gbrain: ['models.drift'] },
  {
    id: 'dream_triage',
    cat: 'task',
    label: '夜间综合·预筛',
    desc: '决定哪些对话值得综合；量大，便宜模型就够（优先级高于 synthesize_verdict）',
    gbrain: ['models.dream.triage'],
  },
  { id: 'dream_patterns', cat: 'task', label: '夜间·模式发现', desc: '跨 take 的主题归纳', gbrain: ['models.dream.patterns'] },
  {
    id: 'extract_atoms',
    cat: 'task',
    label: '原子抽取',
    desc: '把页面拆成 atom 页；量最大的一条流水线',
    gbrain: ['models.dream.extract_atoms'],
  },
  {
    id: 'contextual_synopsis',
    cat: 'task',
    label: '检索上下文摘要',
    desc: '给 chunk 补上下文摘要，直接影响语义检索质量',
    gbrain: ['models.contextual_synopsis'],
  },
  { id: 'fence_repair', cat: 'task', label: '围栏修复', desc: 'facts 围栏/表格的结构修复', gbrain: ['models.fence_repair'] },
  {
    id: 'content_repair',
    cat: 'task',
    label: '正文修复',
    desc: '页面正文的结构修复；留空跟随「围栏修复」',
    gbrain: ['models.content_repair'],
  },
  {
    id: 'contradictions_judge',
    cat: 'task',
    label: '矛盾判官',
    desc: 'find_contradictions 的评判模型',
    gbrain: ['models.eval.contradictions_judge'],
  },
  {
    id: 'brainstorm_judge',
    cat: 'task',
    label: '头脑风暴评审',
    desc: 'brainstorm 成本闸门用的评审模型',
    gbrain: ['models.brainstorm.judge'],
  },
  { id: 'longmemeval', cat: 'task', label: '记忆评测', desc: 'LongMemEval 基准的作答模型', gbrain: ['models.eval.longmemeval'] },
];

// 嵌入模型：页面显示用（第 3 区）。target 来自 models.json（用户选的期望状态），
// active 是 GBrain 当前真正生效的值（宿主同步器从 gbrain config get 抄写回来）。
export const EMBED_INFO = {
  slot: {
    id: 'embedding',
    cat: 'search',
    label: '嵌入模型',
    desc: '语义检索用；改动需要重建向量索引',
  },
  keys: ['embedding_model'],
};

// gbrain 端可选的内置 recipe（大模型走 openai 兼容即可）。
export const GBRAIN_RECIPES = [
  'openai',
  'anthropic',
  'openrouter',
  'dashscope',
  'deepseek',
  'together',
  'google',
  'litellm',
  'voyage',
  'azure_openai',
];

// Hermes 的角色：和 GBrain 一样，只负责「告诉 Hermes 用变量池里的哪一个」。
// 变量池整体会写进 Hermes 的 providers（每个变量一个 provider，provider 名 = 变量 id），
// 所以这里只要决定默认用谁：写进 model.default / model.provider / model.base_url。
export const HERMES_ROLES = [
  { id: 'main', label: '主模型', desc: 'Hermes 对话默认用它', keys: ['model.provider', 'model.default', 'model.base_url'] },
];

// WorkDash（本应用）的模型角色：和 GBrain/Hermes 一样只引用变量池。区别是生效
// 路径——应用自己在每次 LLM 调用时直接读 models.json 解析（lib/control/runtimeModels.js），
// 不经过宿主同步器，所以控制台保存后立即生效，无需等待。
//
// group 决定控制台里的分块，也决定哪些槽位出现在 Meetings 页的「模型设置」里
// （那边只暴露 group === 'meeting'）。
// kind 决定槽位怎么解析：
//   llm（默认）—— 变量的 base_url + api_key + 模型名，缺一不可（workdashResolve）
//   asr        —— 同 llm，但界面给自由文本模型名（转写端点由 base_url 拼）
//   model      —— 只要模型名；地址/密钥由调用方自己的通道决定（实时语音、filetrans）
//   opencode   —— 模型名要写成 `<provider>/<model>`，provider = 变量 id，
//                 必须与 opencode 服务里 enabled 的 provider 名一致
export const WORKDASH_GROUPS = [
  { id: 'meeting', label: '会议纪要', hint: '录音 → 转写 → 摘要 → 排版' },
  { id: 'dashboard', label: '工作台首页', hint: '首页 AI 建议与早报详情' },
  { id: 'voice', label: '聊天语音', hint: 'Hermes 对话页的实时语音识别与朗读' },
  { id: 'ft', label: '微调实验室', hint: 'FT Lab 的对话与评审' },
  { id: 'opencode', label: 'opencode 代理', hint: '排版 / 链接 / 文档解析跑在 opencode 服务上' },
];

export const WORKDASH_SLOTS = [
  { id: 'summary', group: 'meeting', label: '会议摘要', desc: '上传录音 → AI 纪要的主模型' },
  {
    id: 'digest',
    group: 'meeting',
    label: '早报',
    desc: '工作台首页每日早报的生成模型；留空 = 环境变量 DASHBOARD_DIGEST_MODEL_VARIABLE，再留空 = 学校代理',
  },
  {
    id: 'board',
    group: 'dashboard',
    label: 'AI 建议',
    desc: '工作台首页 AI 建议（含早报详情）的编排模型；留空 = 环境变量 DASHBOARD_MODEL_VARIABLE，再留空 = 学校代理。首选失败会自动尝试其它有密钥的变量',
  },
  { id: 'light', group: 'meeting', label: '会议轻任务', desc: '摘要翻译、任务归一化；留空跟随会议摘要' },
  {
    id: 'asr',
    group: 'meeting',
    label: '录音转写（ASR）',
    desc: '本机 SenseVoice 直连边车（长会议不受 Magpie 网关 3 分钟超时限制），或云端 StepFun ASR；云端走 {base}/audio/asr/sse。',
    kind: 'asr',
  },
  {
    id: 'filetrans',
    group: 'meeting',
    label: '云端录音文件转写',
    desc: 'DashScope 录音文件转写（filetrans）用的模型；留空 = QWEN_FILETRANS_MODEL',
    kind: 'model',
  },
  {
    id: 'asr_realtime',
    group: 'voice',
    label: '实时语音识别',
    desc: '聊天页麦克风的实时 ASR；留空 = QWEN_ASR_REALTIME_MODEL',
    kind: 'model',
  },
  {
    id: 'tts_realtime',
    group: 'voice',
    label: '实时语音合成',
    desc: '聊天页朗读的实时 TTS；留空 = QWEN_TTS_REALTIME_MODEL',
    kind: 'model',
  },
  { id: 'ft_llm', group: 'ft', label: '微调实验室·对话', desc: 'FT Lab 的对话/生成模型；留空 = FT_LLM_MODEL', kind: 'model' },
  { id: 'ft_judge', group: 'ft', label: '微调实验室·评审', desc: 'FT Lab 的质检与对照组评审；留空 = FT_JUDGE_MODEL', kind: 'model' },
  {
    id: 'opencode_formatter',
    group: 'opencode',
    label: '会议排版 agent',
    desc: 'opencode 服务上跑排版 agent 用的模型；留空 = OPENCODE_FORMATTER_MODEL',
    kind: 'opencode',
  },
  {
    id: 'opencode_linker',
    group: 'opencode',
    label: '链接 agent',
    desc: '人名解析 / 反向链接 lint；留空 = OPENCODE_LINKER_MODEL',
    kind: 'opencode',
  },
  {
    id: 'opencode_parser',
    group: 'opencode',
    label: '文档解析 agent',
    desc: '附件正文抽取；留空 = OPENCODE_PARSER_MODEL，再留空跟随排版 agent',
    kind: 'opencode',
  },
];

// 英语学习中心（services/english-center 边车）的模型槽位。
// 生效路径与 WorkDash 一致：apply() 直接把选中的变量写进边车的 config.json，
// 边车按 mtime 热加载，所以保存后立即生效、不用重启容器。
// 视觉/批改/备用走变量池；TTS/ASR 支持本机直连、经 Magpie 的本地模型，以及云端。
export const ENGLISH_SLOTS = [
  { id: 'vlm', label: '作业识别（视觉）', desc: '扫描件 / 照片按题结构化 + 手写答案', kind: 'llm' },
  { id: 'llm', label: '学习项提炼 / 兜底', desc: '从错题和词库提炼单词，兼对话兜底（不推理，快）', kind: 'llm' },
  { id: 'llm_fallback', label: '备用模型', desc: '主模型 402 / 不可用时自动降级', kind: 'llm' },
  { id: 'chat', label: '对话模型', desc: '口语对话用，比批改更看重速度（如 step-1o-turbo-vision）', kind: 'llm' },
  { id: 'llm_grade', label: '批改模型', desc: '只给参考答案，对错由规则比对；不推理、快', kind: 'llm' },
  { id: 'planner', label: '会话大纲', desc: '开始对话 / 听写前，按掌握度和出现频次列本次要练什么', kind: 'llm' },
  { id: 'summary', label: '会话总结', desc: '结束后总结表现、判定目标词、收新词进单词本', kind: 'llm' },
  {
    id: 'tts',
    label: '语音合成 TTS',
    desc: '念听写句子和 AI 回复；本地离线、云端无冷启动',
    kind: 'local',
    options: [
      { value: 'piper:en_US-lessac-medium', label: '本地 piper · lessac（直连，离线）' },
      { value: 'magpie:local-tts/piper-en_US-lessac-medium', label: 'Magpie 本地 Piper（经网关）' },
      { value: 'stepfun:cixingnansheng', label: '云端 stepaudio · 磁性男声（需订阅）' },
    ],
  },
  {
    id: 'asr',
    label: '语音识别 ASR',
    desc: '把你说的话转成文字；云端 0.4 秒、本地热 0.3 秒但冷启动 7 秒',
    kind: 'local',
    options: [
      { value: 'local:sensevoice-small', label: '本地 SenseVoice（直连，离线）' },
      { value: 'magpie:local-asr/sensevoice-small', label: 'Magpie 本地 SenseVoice（经网关）' },
      { value: 'stepfun:stepaudio-2.5-asr', label: '云端 stepaudio-2.5-asr（需订阅）' },
    ],
  },
];

// 边车配置文件的落点：app 容器里挂的是宿主 ~/workdash/english-center。
const ENGLISH_CONFIG = process.env.ENGLISH_CONFIG || '/app/english-center/config.json';
const REASONING_EFFORTS = ['none', 'low', 'medium', 'high'];

// Hermes provider 的密钥环境变量名：变量 id → <VAR_ID>_API_KEY（写进 ~/.hermes/.env，
// providers 里用 key_env 引用）。Hermes 每次解析凭证都重读 .env，所以改密钥不用重启。
export function hermesEnvKey(varId) {
  return String(varId || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') + '_API_KEY';
}

function emptyVariable() {
  return { label: '', base_url: '', api_key: '', model: '', models: [], api_mode: 'chat_completions', gbrain: '' };
}

function seed() {
  const variables = {};
  const gbrain = {};
  const hermes = {};
  for (const slot of SLOTS) gbrain[slot.id] = { var: '' };
  // 嵌入模型的期望状态（不随角色同步写配置，只作为重建向量的目标）。
  gbrain.embedding = { var: '', model: '' };
  // Hermes：各角色指向变量池里的一个变量（v7 起）。
  for (const role of HERMES_ROLES) hermes[role.id] = { var: '', model: '' };
  // WorkDash：各角色指向变量池里的一个变量（v8 起）。
  const workdash = {};
  for (const slot of WORKDASH_SLOTS) workdash[slot.id] = { var: '', model: '' };

  // 英语学习中心（v9 起）：llm 角色引用变量，local 角色只存模型名。
  const english = {};
  for (const slot of ENGLISH_SLOTS) {
    english[slot.id] =
      slot.kind === 'llm'
        ? { var: '', model: '', max_tokens: '', temperature: '', reasoning_effort: 'none' }
        : { var: '', model: '', base_url: '' };
  }

  // 初始值一律留空，绝不把密钥写进源码。需要预置时用 CONTROL_MODELS_SEED（JSON）注入。
  try {
    if (process.env.CONTROL_MODELS_SEED) {
      const s = JSON.parse(process.env.CONTROL_MODELS_SEED);
      if (s.variables) Object.assign(variables, s.variables);
      if (s.gbrain) Object.assign(gbrain, s.gbrain);
      if (s.hermes) Object.assign(hermes, s.hermes);
    }
  } catch (e) {
    /* ignore */
  }

  return { version: 10, variables, gbrain, hermes, workdash, english };
}

function slug(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// 把旧结构（变量只带 provider 名）补全为自包含变量：接口/密钥/recipe 从旧 providers 表取。
function normalizeVariable(v, oldProviders) {
  const out = { ...emptyVariable(), ...v };
  if (out.provider) {
    const p = (oldProviders && oldProviders[out.provider]) || {};
    if (!out.base_url) out.base_url = p.base_url || '';
    if (!out.api_key) out.api_key = p.api_key || '';
    if (!out.gbrain) out.gbrain = p.gbrain || out.provider || '';
    if (p.api_mode && out.api_mode === 'chat_completions') out.api_mode = p.api_mode;
  }
  delete out.provider;

  // 细分模型：一个 API 变量（地址+密钥+recipe）可以覆盖多个模型。清成去重的字符串
  // 数组；默认模型必须留在列表里，列表有货而默认为空时取第一个。
  let models = Array.isArray(out.models) ? out.models : [];
  models = [...new Set(models.map((m) => String(m || '').trim()).filter(Boolean))];
  const def = String(out.model || '').trim();
  if (def && !models.includes(def)) models.unshift(def);
  if (!def && models.length) out.model = models[0];
  out.models = models;
  return out;
}

// 变量可选的细分模型：显式 models 之外兜一个默认模型。
export function variableModels(v) {
  if (!v) return [];
  const list = Array.isArray(v.models) ? v.models.map((m) => String(m || '').trim()).filter(Boolean) : [];
  const def = String(v.model || '').trim();
  if (def && !list.includes(def)) list.unshift(def);
  return [...new Set(list)];
}

// 某个 GBrain 角色最终要落盘的模型名：角色级细分模型优先，否则用变量默认模型。
export function resolveModel(v, ref) {
  const m = String((ref && ref.model) || '').trim();
  return m || String((v && v.model) || '').trim();
}

function ensureVariable(out, oldProviders, provider, model) {
  const p = (oldProviders && oldProviders[provider]) || {};
  const base_url = p.base_url || '';
  const api_key = p.api_key || '';
  const gbrain = p.gbrain || provider || '';
  for (const [id, v] of Object.entries(out.variables)) {
    if (v.base_url === base_url && v.model === model && (v.gbrain || '') === (gbrain || '')) return id;
  }
  let base = slug(model) || slug(provider) || 'var';
  let id = base;
  let n = 2;
  while (out.variables[id]) id = base + '-' + n++;
  out.variables[id] = {
    label: model || provider || '未命名',
    base_url,
    api_key,
    model,
    api_mode: p.api_mode || 'chat_completions',
    gbrain,
  };
  return id;
}

function normalize(reg) {
  const out = seed();
  if (!reg || typeof reg !== 'object') return out;

  const oldProviders =
    reg.providers && typeof reg.providers === 'object' ? reg.providers : {};

  const variables = {};
  if (reg.variables && typeof reg.variables === 'object') {
    for (const [id, v] of Object.entries(reg.variables)) variables[id] = normalizeVariable(v, oldProviders);
  }
  out.variables = variables;

  const legacySlots = reg.slots && typeof reg.slots === 'object' ? reg.slots : {};

  const gSrc = reg.gbrain && typeof reg.gbrain === 'object' ? reg.gbrain : null;
  for (const slot of SLOTS) {
    if (gSrc && gSrc[slot.id] && typeof gSrc[slot.id].var === 'string') {
      const ref = { var: gSrc[slot.id].var };
      const m = String(gSrc[slot.id].model || '').trim();
      if (m) ref.model = m;
      out.gbrain[slot.id] = ref;
      continue;
    }
    const s = legacySlots[slot.id];
    if (!s || typeof s !== 'object') continue;
    if (typeof s.var === 'string') {
      out.gbrain[slot.id] = { var: s.var };
      continue;
    }
    const provider = String(s.provider || '').trim();
    const model = String(s.model || '').trim();
    out.gbrain[slot.id] = { var: model || provider ? ensureVariable(out, oldProviders, provider, model) : '' };
  }

  // 嵌入模型（v6）：期望状态单独放 gbrain.embedding；旧文件里如果有就带过来。
  if (gSrc && gSrc.embedding && typeof gSrc.embedding === 'object') {
    out.gbrain.embedding = {
      var: typeof gSrc.embedding.var === 'string' ? gSrc.embedding.var : '',
      model: String(gSrc.embedding.model || '').trim(),
    };
  }

  // Hermes（v7）：角色 → 变量池里的一个变量（+可选细分模型）。
  const hSrc = reg.hermes && typeof reg.hermes === 'object' ? reg.hermes : null;
  if (hSrc) {
    for (const role of HERMES_ROLES) {
      const s = hSrc[role.id];
      if (!s || typeof s !== 'object') continue;
      const ref = { var: typeof s.var === 'string' ? s.var : '', model: '' };
      const m = String(s.model || '').trim();
      if (m) ref.model = m;
      out.hermes[role.id] = ref;
    }
  }

  // WorkDash（v8）：角色 → 变量池里的一个变量（+可选细分模型）。
  const wSrc = reg.workdash && typeof reg.workdash === 'object' ? reg.workdash : null;
  if (wSrc) {
    for (const slot of WORKDASH_SLOTS) {
      const s = wSrc[slot.id];
      if (!s || typeof s !== 'object') continue;
      const ref = { var: typeof s.var === 'string' ? s.var : '', model: '' };
      const m = String(s.model || '').trim();
      if (m) ref.model = m;
      out.workdash[slot.id] = ref;
    }
  }

  // 英语学习中心（v9）：llm 角色多带生成参数，local 角色只带模型名。
  const eSrc = reg.english && typeof reg.english === 'object' ? reg.english : null;
  if (eSrc) {
    for (const slot of ENGLISH_SLOTS) {
      const s = eSrc[slot.id];
      if (!s || typeof s !== 'object') continue;
      if (slot.kind === 'llm') {
        out.english[slot.id] = {
          var: typeof s.var === 'string' ? s.var : '',
          model: String(s.model || '').trim(),
          max_tokens: s.max_tokens === '' || s.max_tokens == null ? '' : Number(s.max_tokens) || '',
          temperature:
            s.temperature === '' || s.temperature == null ? '' : String(s.temperature),
          reasoning_effort: REASONING_EFFORTS.includes(s.reasoning_effort) ? s.reasoning_effort : 'none',
        };
      } else {
        out.english[slot.id] = {
          var: typeof s.var === 'string' ? s.var : '',
          model: String(s.model || '').trim(),
          base_url: String(s.base_url || '').trim(),
        };
      }
    }
  }

  return out;
}

// WorkDash 角色的生效解析：变量 + 细分模型 → { model, baseUrl, apiKey, source }。
// 没选变量或变量缺地址/模型时返回 null（调用方回落到 env / DB 的既有行为）。
// light（轻任务）留空时跟随 summary（会议摘要）的变量与细分模型。
export function workdashResolve(reg, slotId) {
  if (!WORKDASH_SLOTS.some((s) => s.id === slotId)) return null;
  const ref = (reg.workdash || {})[slotId] || {};
  let v = (reg.variables || {})[ref.var];
  if (!v && slotId === 'light') {
    const main = (reg.workdash || {}).summary || {};
    v = (reg.variables || {})[main.var];
    if (v) {
      const m = String(main.model || '').trim() || String(v.model || '').trim();
      return v.base_url && m
        ? { model: m, baseUrl: String(v.base_url), apiKey: String(v.api_key || ''), source: 'workdash' }
        : null;
    }
  }
  if (!v) return null;
  const model = resolveModel(v, ref);
  if (!String(v.base_url || '').trim() || !model) return null;
  return { model, baseUrl: String(v.base_url), apiKey: String(v.api_key || ''), source: 'workdash' };
}

// 槽位的原始引用：不要求变量填了 base_url。实时语音 / filetrans / opencode 这些
// 调用不走注册表里的地址（地址由各自的通道决定），只需要「用哪个模型名」。
// 返回 null 表示没选变量——调用方回落到 env / 内置默认。
export function workdashSlot(reg, slotId) {
  const meta = WORKDASH_SLOTS.find((s) => s.id === slotId);
  if (!meta) return null;
  const ref = (reg.workdash || {})[slotId] || {};
  const varId = String(ref.var || '').trim();
  if (!varId) return null;
  const v = (reg.variables || {})[varId] || null;
  const model = resolveModel(v, ref);
  return {
    id: slotId,
    kind: meta.kind || 'llm',
    group: meta.group || 'meeting',
    varId,
    variable: v,
    model,
    baseUrl: String((v && v.base_url) || '').replace(/\/+$/, ''),
    apiKey: String((v && v.api_key) || ''),
  };
}

// opencode 代理用的模型串：`<provider>/<model>`，provider 名 = 变量 id。
// opencode 服务只认它自己 enabled_providers 里的 provider 名，所以变量 id 必须
// 与之对齐（控制台里给 opencode 建变量时用同名 id）。
export function workdashOpencodeModel(reg, slotId) {
  const s = workdashSlot(reg, slotId);
  if (!s || !s.model) return null;
  return `${s.varId}/${s.model}`;
}

// gbrain 的嵌入槽位（第 3 区）。WorkDash 侧自己做语义检索时必须用同一个模型，
// 否则查询向量和库里向量的空间不一致，检索结果无意义。
export function gbrainEmbedTarget(reg) {
  const ref = (reg.gbrain || {}).embedding || {};
  const varId = String(ref.var || '').trim();
  if (!varId) return null;
  const v = (reg.variables || {})[varId] || null;
  const model = resolveModel(v, ref);
  if (!v || !model || !String(v.base_url || '').trim()) return null;
  return {
    varId,
    model,
    baseUrl: String(v.base_url).replace(/\/+$/, ''),
    apiKey: String(v.api_key || ''),
  };
}
  try {
    fs.mkdirSync(DIR, { recursive: true });
  } catch (e) {}
export function save(reg) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
  } catch (e) {}
  const data = normalize(reg);
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
  return data;
}

// 读当前注册表（归一化成 v6 结构）；文件缺失/损坏时给空白种子，不自动落盘。
export function load() {
  try {
    return normalize(JSON.parse(fs.readFileSync(FILE, 'utf8')));
  } catch (e) {
    return seed();
  }
}

function audit(line) {
  try {
    fs.appendFileSync(AUDIT, '[' + new Date().toISOString() + '] ' + line + '\n');
  } catch (e) {}
}

function resolveVar(reg, ref) {
  const vars = reg.variables || {};
  return ref && ref.var && vars[ref.var] ? vars[ref.var] : null;
}

// Hermes 侧要写什么（纯计算，供界面预览 + 宿主同步器各自实现同一套规则）：
//   变量池 → providers（每个有接口的变量一个 provider，provider 名 = 变量 id）
//   角色    → model.default / model.provider / model.base_url
export function hermesPlans(reg) {
  const variables = reg.variables || {};
  const hermes = reg.hermes || {};
  const providers = [];
  for (const [id, v] of Object.entries(variables)) {
    if (!v || !String(v.base_url || '').trim()) continue;
    providers.push({
      id,
      label: v.label || id,
      base_url: String(v.base_url),
      key_env: hermesEnvKey(id),
      has_key: Boolean(String(v.api_key || '').trim()),
      transport: v.api_mode || 'chat_completions',
      models: variableModels(v),
    });
  }
  const roles = [];
  for (const role of HERMES_ROLES) {
    const ref = hermes[role.id] || {};
    const v = variables[ref.var];
    if (!v) continue;
    const model = resolveModel(v, ref);
    if (!model) continue;
    roles.push({
      role: role.id,
      var: ref.var,
      model,
      provider: ref.var,
      base_url: String(v.base_url || ''),
    });
  }
  return { providers, roles };
}

// 宿主同步器写回的状态：好让界面显示「是否已生效」。
const SYNC_STATE = path.join(DIR, 'models-applied.json');

function readSyncState() {
  try {
    return JSON.parse(fs.readFileSync(SYNC_STATE, 'utf8'));
  } catch (e) {
    return null;
  }
}

function syncFresh() {
  try {
    return fs.statSync(SYNC_STATE).mtimeMs >= fs.statSync(FILE).mtimeMs;
  } catch (e) {
    return false;
  }
}

export function gbrainSync() {
  const s = readSyncState();
  if (!s) return { applied_at: '', keys: 0, fresh: false, active: {}, errors: [] };
  return {
    applied_at: s.applied_at || '',
    keys: Object.keys(s.config || {}).length,
    fresh: syncFresh(),
    active: s.active || {},
    errors: s.errors || [],
  };
}

// Hermes 的生效状态：宿主同步器写进 models-applied.json 的 hermes 字段。
export function hermesSync() {
  const s = readSyncState();
  const h = (s && s.hermes) || null;
  if (!h) return { applied_at: '', providers: 0, model: '', errors: [], written: false };
  return {
    applied_at: h.applied_at || '',
    providers: h.providers || 0,
    model: h.model || '',
    errors: h.errors || [],
    written: Boolean(h.written),
    managed: h.managed || [],
  };
}

// 重建向量的请求文件：控制台写、宿主同步器消费（真正跑 gbrain migrate embeddings）。
const REINDEX_FILE = path.join(DIR, 'models-reindex.json');

export function reindexStatus() {
  try {
    return JSON.parse(fs.readFileSync(REINDEX_FILE, 'utf8'));
  } catch (e) {
    return null;
  }
}

// 发起重建：把期望目标写进 models.json（gbrain.embedding），并落一个 pending 请求，
// 宿主同步器下一分钟内会按它跑 gbrain migrate embeddings --to ... --dim ... --yes。
export function requestReindex(reg, opts = {}) {
  const data = save(reg);
  const emb = data.gbrain.embedding || {};
  const v = resolveVar(data, emb);
  const model = String(emb.model || '').trim() || String((v && v.model) || '').trim();
  const recipe = String((v && v.gbrain) || '').trim();
  if (!recipe || !model) {
    return { ok: false, error: '嵌入模型还没选全（变量 + 模型），先在第 1、3 区选好再重建' };
  }
  const maxCost = Math.max(0.05, Number(opts.max_cost_usd) || 1);
  const req = {
    state: 'pending',
    target: recipe + ':' + model,
    max_cost_usd: maxCost,
    requested_at: new Date().toISOString(),
    log: '',
    finished_at: '',
  };
  fs.writeFileSync(REINDEX_FILE, JSON.stringify(req, null, 2));
  audit('reindex request target=' + req.target + ' max_cost_usd=' + maxCost);
  return { ok: true, reindex: req, sync: gbrainSync() };
}

// 只落盘期望状态 + 审计（真正写入由宿主同步器完成）。
function applyGbrain(reg) {
  const vars = Object.values(reg.variables || {});
  const notes = [];
  const plans = [];
  for (const slot of SLOTS) {
    const v = resolveVar(reg, reg.gbrain && reg.gbrain[slot.id]);
    if (!v) continue;
    const model = resolveModel(v, reg.gbrain && reg.gbrain[slot.id]);
    if (!model) continue;
    const recipe = String(v.gbrain || '').trim();
    if (!recipe) continue;
    plans.push(slot.id + '=' + recipe + ':' + model);
  }
  const recipes = [...new Set(vars.map((v) => String(v.gbrain || '').trim()).filter(Boolean))];
  audit('gbrain plan roles=' + plans.length + ' recipes=' + recipes.join(','));
  if (plans.length) notes.push('已登记 ' + plans.length + ' 个角色，宿主同步器约 1 分钟内生效');
  return { notes, plans };
}

// Hermes 侧只做登记：变量池 → providers、角色 → model.default，真正写入由宿主同步器完成。
function applyHermes(reg) {
  const { providers, roles } = hermesPlans(reg);
  const notes = [];
  if (providers.length) {
    notes.push('hermes: ' + providers.length + ' 个变量会写成 provider（' + providers.map((p) => p.id).join('、') + '）');
  } else {
    notes.push('hermes: 变量池里没有填了接口地址的变量，providers 块不改');
  }
  for (const r of roles) notes.push('hermes: 主模型 = ' + r.provider + ':' + r.model);
  if (!roles.length) notes.push('hermes: 没选主模型，model 块不改');
  audit('hermes plan providers=' + providers.length + ' roles=' + roles.length);
  return { notes, providers, roles };
}

// 英语学习中心：直接把选中的变量写进边车的 config.json（边车按 mtime 热加载）。
// 只有选了变量/模型的槽位才覆盖，留空的保持边车现状——避免一次保存把没配的项清掉。
function applyEnglish(reg) {
  const notes = [];
  const slots = reg.english || {};
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(ENGLISH_CONFIG, 'utf8'));
  } catch (e) {
    return { notes: ['english: 读不到 ' + ENGLISH_CONFIG + '（app 容器没挂这个目录？），这次不改边车配置'], changed: 0 };
  }
  const models = { ...(cfg.models || {}) };
  let changed = 0;
  let providerVar = null;
  for (const slot of ENGLISH_SLOTS) {
    const s = slots[slot.id] || {};
    if (slot.kind === 'llm') {
      const v = (reg.variables || {})[s.var];
      const model = resolveModel(v, s);
      if (!v || !model) continue;
      if (!providerVar && String(v.base_url || '').trim()) providerVar = v;
      const next = {
        ...(models[slot.id] || {}),
        provider: String(v.gbrain || 'console'),
        model,
        reasoning_effort: s.reasoning_effort || 'none',
      };
      // 每个槽位可以走不同线路（step_plan 慢但便宜 / v1 低延迟）
      if (String(v.base_url || '').trim()) next.base_url = String(v.base_url).replace(/\/+$/, '');
      if (String(v.api_key || '').trim()) next.api_key = String(v.api_key);
      if (s.max_tokens !== '' && s.max_tokens != null) next.max_tokens = Number(s.max_tokens);
      if (s.temperature !== '' && s.temperature != null) next.temperature = Number(s.temperature);
      models[slot.id] = next;
      changed += 1;
    } else {
      const section = slot.id === 'asr' ? 'asr' : 'tts';
      const v = (reg.variables || {})[s.var];
      if (v) {
        // 语音槽位也可以直接引用全局变量：地址和密钥都从变量继承，
        // model 用槽位里选的细分模型，没选就用变量默认模型。
        const rawModel = resolveModel(v, s);
        if (!rawModel) continue;
        // 选了变量就是云端端点；补 stepfun: 前缀让边车走云端而不是本地 piper。
        const model = rawModel.includes(':') ? rawModel : `stepfun:${rawModel}`;
        const next = { ...(cfg[section] || {}), model };
        if (slot.id === 'tts' && /tts|^stepaudio|^step-tts/i.test(rawModel)) {
          // 变量里的模型名（stepaudio-2.5-tts）是模型，不是音色 id
          next.stepfun_model = rawModel;
          next.model = 'stepfun:cixingnansheng';
        } else if (slot.id === 'asr') {
          // 边车 _stepfun_asr() 读的是 asr.stepfun_model；只写 asr.model 的话
          // 它会掉到 server.py 里的字面量兜底，控制台改了也不生效。
          next.stepfun_model = rawModel.includes(':') ? rawModel.split(':').pop() : rawModel;
        }
        if (String(v.base_url || '').trim()) {
          next.base_url = String(v.base_url).replace(/\/+$/, '');
        }
        if (String(v.api_key || '').trim()) next.api_key = String(v.api_key);
        cfg[section] = next;
        changed += 1;
        continue;
      }
      const model = String(s.model || '').trim();
      if (!model) continue;
      cfg[section] = { ...(cfg[section] || {}), model };
      // 带 `后端:` 前缀时不能再把整串写进 voice，否则 piper 会找不到音色
      if (slot.id === 'tts' && !model.includes(':')) cfg[section].voice = model;
      // Magpie 选项用 magpie: 前缀；地址和密钥从 Magpie 变量注入，边车走 OpenAI
      // speech/transcriptions，而不是本机或 StepFun 直连。
      if (model.startsWith('magpie:')) {
        const mv = (reg.variables || {})['magpie-workdash'] || (reg.variables || {})['magpie'];
        if (mv && String(mv.base_url || '').trim()) {
          cfg[section].base_url = String(mv.base_url).replace(/\/+$/, '');
        }
        if (mv && String(mv.api_key || '').trim()) cfg[section].api_key = String(mv.api_key);
      }
      // 云端选项（stepfun:xxx）同时落 stepfun_model，边车才不会用字面量兜底
      if (model.includes(':') && !/^(local|piper|magpie):/.test(model)) {
        cfg[section].stepfun_model = model.split(':').pop();
      }
      if (String(s.base_url || '').trim()) cfg[section].base_url = String(s.base_url).trim();
      changed += 1;
    }
  }
  cfg.models = models;
  if (providerVar) {
    cfg.gateway = {
      ...(cfg.gateway || {}),
      base_url: String(providerVar.base_url).replace(/\/+$/, ''),
    };
    if (String(providerVar.api_key || '').trim()) cfg.gateway.api_key = String(providerVar.api_key);
  }
  try {
    fs.writeFileSync(ENGLISH_CONFIG, JSON.stringify(cfg, null, 2));
    notes.push('english: 已写入边车配置（' + changed + ' 个槽位），热加载立即生效');
    audit('english apply slots=' + changed + ' file=' + ENGLISH_CONFIG);
  } catch (e) {
    notes.push('english: 写入失败 ' + String(e.message || e));
  }
  return { notes, changed };
}

export async function apply(reg) {
  const data = save(reg);
  const g = applyGbrain(data);
  const h = applyHermes(data);
  const e = applyEnglish(data);
  audit(
    'models apply variables=' +
      Object.keys(data.variables).length +
      ' gbrain_roles=' +
      (g.plans || []).length +
      ' hermes_providers=' +
      h.providers.length +
      ' english_slots=' +
      e.changed,
  );
  return {
    ok: true,
    gbrain: [],
    gbrainPlans: g.plans || [],
    gbrainNotes: g.notes,
    hermesPlans: h.roles || [],
    hermesProviders: h.providers || [],
    hermesNotes: h.notes,
    englishNotes: e.notes,
    extra: [...g.notes, ...h.notes, ...e.notes],
    sync: gbrainSync(),
    hermesSync: hermesSync(),
    reindex: reindexStatus(),
  };
}
