/**
 * lib/dashboard/llm.js — 建议栏的「编排层」。
 *
 * 模型在这里只做三件事：挑候选、排顺序、写一句人话。
 * 它不生成数字、时间、链接，也不生成指标块 —— 那些来自 facts/候选，
 * 由前端直接渲染。这样既防幻觉，又把 prompt 压到几百 token。
 *
 * 任何失败（没模型、超时、JSON 不合法、引用了不存在的候选）都返回 null，
 * 由 board.js 回落到 rulesBoard()。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  completeChat,
  listModelVariables,
  resolveModelVariable,
} from '@/lib/dingtalkMonitor/generate';

export const PROMPT_VERSION = 'dashboard-v1';
// 首选模型给足时间：step-3.x 这类推理模型编排一屏要 20~60 秒（早报给到 120s），
// 之前 20s 会让唯一能用的 var-1 也超时，导致回退全灭。
const MODEL_TIMEOUT_MS = 60000;
// 回退候选：端点已知多半不健康（404/502），每次只给短时间，避免拖垮整体。
const FALLBACK_TIMEOUT_MS = 15000;
// 整轮回退的总预算：getBoard 是同步阻塞的，必须封顶。
const TOTAL_BUDGET_MS = 95000;
/**
 * 默认不让推理模型思考：思考 token 会吃满 max_tokens 并让 content 为空，
 * 而「挑几条候选 + 写一句话」不需要长推理。网关支持 none/low/medium/high。
 */
export const REASONING_EFFORT = process.env.DASHBOARD_REASONING_EFFORT || 'none';

/** 模型只允许产出这几类块；metrics/digest 由服务端确定性地补。 */
const MODEL_BLOCK_TYPES = new Set(['focus', 'list', 'agenda', 'cta', 'note', 'plan']);
const MAX_MODEL_BLOCKS = 4;

/**
 * 解析出用于编排的模型变量。
 *
 * 优先级：控制台「AI 建议」槽位（workdash.board）→ env 显式指定 →
 * 控制台模型池里的 School（学校代理）→ 控制台 WorkDash 角色（workdash.summary）
 * → 第一个可用变量。
 * 「School」按 id 与 label 双匹配，控制台里改了变量名也不会失效。
 * @returns {object|null}
 */
export function resolveDashboardModelVar(preferredId = '') {
  // 控制台「AI 建议」槽位最优先（与早报的 digest 槽位一致）：
  // 用户在控制台填了自己的模型，这里就必须用它，而不是被 school 抢先。
  const slot = readWorkdashSlot('board');
  if (slot.varId) {
    const base = resolveModelVariable(slot.varId);
    if (base?.apiKey) return { ...base, model: slot.model || base.model };
  }

  const wanted = String(preferredId || process.env.DASHBOARD_MODEL_VARIABLE || '').trim();
  if (wanted) {
    const exact = resolveModelVariable(wanted);
    if (exact?.apiKey) return exact;
  }

  const variables = listModelVariables().filter((item) => item.hasKey);
  if (variables.length === 0) return null;

  // 控制台里的 School 模型（学校代理）。
  const school = variables.find(
    (item) =>
      item.id === 'school' ||
      /school/i.test(String(item.label || '')) ||
      String(item.label || '').includes('学校代理'),
  );
  if (school) return resolveModelVariable(school.id);

  // 没找到 School 时，跟随控制台给 WorkDash 选的角色。
  const roleVar = readWorkdashRoleVariable();
  if (roleVar) {
    const resolved = resolveModelVariable(roleVar);
    if (resolved?.apiKey) return resolved;
  }

  return resolveModelVariable(variables[0].id);
}

/** 读控制台（模型管理）里某个 WorkDash 角色选的变量 + 具体模型。 */
function readWorkdashSlot(slotId) {
  try {
    const dir = process.env.MODELS_DIR || '/app/models';
    const registry = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'));
    const role = registry?.workdash?.[slotId] || {};
    return { varId: String(role.var || '').trim(), model: String(role.model || '').trim() };
  } catch {
    return { varId: '', model: '' };
  }
}

/** 读控制台（模型管理）里 WorkDash 会议摘要角色选的变量，只取变量名。 */
function readWorkdashRoleVariable() {
  return readWorkdashSlot('summary').varId;
}

/**
 * 早报的模型解析顺序：控制台「早报」槽位 → DASHBOARD_DIGEST_MODEL_VARIABLE → 默认链路。
 * 控制台槽位可以再指定变量里的具体模型，所以这里手动覆盖 model。
 */
function resolveDigestModelVar() {
  const slot = readWorkdashSlot('digest');
  if (slot.varId) {
    const base = resolveModelVariable(slot.varId);
    if (base?.apiKey) return { ...base, model: slot.model || base.model };
  }
  return resolveDashboardModelVar(process.env.DASHBOARD_DIGEST_MODEL_VARIABLE || '');
}

/**
 * 编排/详情的候选模型清单（有序、去重、只含有密钥的）：
 * 首选（resolveDashboardModelVar）→ 控制台早报槽位（已验证能用的模型）
 * → 控制台会议摘要槽位 → 其余全部可用变量。
 * 首选失败时按序回退，避免一个死 key（如学校代理预算耗尽）拖垮整个功能。
 * @returns {Array<object>}
 */
export function dashboardModelCandidates() {
  const ordered = [];
  const seen = new Set();
  const push = (v) => {
    if (v?.apiKey && v.id && !seen.has(v.id)) {
      seen.add(v.id);
      ordered.push(v);
    }
  };
  push(resolveDashboardModelVar());
  // 早报槽位的模型是「已知能生成」的，回退时优先试它。
  const digestId = readWorkdashSlot('digest').varId;
  if (digestId) push(resolveModelVariable(digestId));
  const summaryId = readWorkdashSlot('summary').varId;
  if (summaryId) push(resolveModelVariable(summaryId));
  for (const item of listModelVariables()) {
    if (item.hasKey) push(resolveModelVariable(item.id));
  }
  return ordered;
}

/**
 * 依次尝试候选模型，返回第一个成功的原始输出；某个失败才试下一个。
 * 全部失败抛出最后一个错误（调用方据此回落规则版面 / 报 model-failed）。
 * @param {{system:string,user:string,maxTokens:number,temperature:number,timeoutMs:number}} args
 * @param {{candidates?:Array<object>, complete?:Function}} [deps] 测试注入用
 * @returns {Promise<{raw:string, model:string}>}
 */
export async function completeWithFallback(
  { system, user, maxTokens, temperature, timeoutMs },
  { candidates = dashboardModelCandidates(), complete = completeChat } = {},
) {
  let lastError = null;
  const startedAt = Date.now();
  for (let i = 0; i < candidates.length; i += 1) {
    const modelVar = candidates[i];
    const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
    if (remaining <= 1000) {
      console.warn('[dashboard] 候选模型总预算用尽，停止回退');
      break;
    }
    // 首选给足 timeoutMs；回退候选只给短超时，避免坏端点拖垮整轮。
    const perCall = i === 0 ? timeoutMs : Math.min(FALLBACK_TIMEOUT_MS, timeoutMs);
    const callTimeout = Math.min(perCall, remaining);
    try {
      const raw = await complete({
        modelVar,
        system,
        user,
        maxTokens,
        temperature,
        timeoutMs: callTimeout,
        reasoningEffort: REASONING_EFFORT,
      });
      return { raw, model: modelVar.model || modelVar.id };
    } catch (error) {
      lastError = error;
      console.warn(
        `[dashboard] 模型 ${modelVar.id} 调用失败，尝试下一个:`,
        error?.message || error,
      );
    }
  }
  throw lastError || new Error('no dashboard model available');
}

/**
 * 让模型编排一屏建议。
 * @param {object} args
 * @param {Array<object>} args.candidates  候选池（已按价值分排序）
 * @param {object} args.facts
 * @param {object} args.z                  zonedParts()
 * @param {object|null} [args.previous]    上一版建议（避免大改，减少无意义抖动）
 * @returns {Promise<{blocks: Array<object>, model: string}|null>}
 */
export async function orchestrateBoard({ candidates, facts, z, previous = null } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (dashboardModelCandidates().length === 0) return null;

  const recentBlocks = (previous?.blocks || [])
    .filter((block) => MODEL_BLOCK_TYPES.has(block.type))
    .map((block) => ({ type: block.type, candidates: block.candidates || [] }))
    .slice(0, 4);

  const user = buildUserPrompt({ candidates, facts, z, recentBlocks });

  let raw;
  let model;
  try {
    ({ raw, model } = await completeWithFallback({
      system: SYSTEM_PROMPT,
      user,
      maxTokens: 1200,
      temperature: 0.3,
      timeoutMs: MODEL_TIMEOUT_MS,
    }));
  } catch (error) {
    console.warn('[dashboard] 编排模型调用失败，回落规则版面:', error?.message || error);
    return null;
  }

  const parsed = parseJsonLoose(raw);
  const blocks = sanitizeBlocks(parsed?.blocks, candidates);
  if (!blocks) {
    console.warn('[dashboard] 编排结果不合法，回落规则版面');
    return null;
  }
  return { blocks, model };
}

/**
 * 早报：全球早间新闻为主体，结尾可带个人提醒。
 * 新闻来自 news.js 抓到的当日列表；模型只做整理和取舍，不能编造。
 * @returns {Promise<string|null>} markdown
 */
export async function composeDigest({ candidates, facts, z, news = null } = {}) {
  const modelVar = resolveDigestModelVar();
  if (!modelVar) return null;

  const sections = [
    `今天是 ${z.dateStr} ${z.weekdayZh}。`,
  ];
  if (news?.report) {
    sections.push(
      news.aiItems?.length
        ? '以下是今天抓取好的 AI·数码新闻素材（RSS 真实信源，标题多为英文，整理成中文；链接仅作来源标注参考，不要把 URL 写进正文）：'
        : '以下是今天抓取好的全球热点简报（X/YouTube/Instagram/Facebook 热点，真实信源）：',
      news.report.slice(0, 6000),
    );
    if (news.hotReport) {
      sections.push(
        '',
        '另有今天的 X 热搜榜（补充素材，可选）：从中挑与 AI/数码相关或确实重大的话题 0~4 条融进新闻速览，没有合适的就一条都不要硬凑，也不要单独开新的小节：',
        news.hotReport.slice(0, 2500),
      );
    }
  } else if (news && Array.isArray(news.items) && news.items.length > 0) {
    sections.push(
      '以下是今天抓取到的新闻要点（真实信源，按原顺序）：',
      news.items.map((item, index) => `${index + 1}. ${item}`).join('\n'),
    );
  } else {
    sections.push('（今天的新闻源没有抓到内容，请只写个人事项部分。）');
  }
  sections.push(
    '',
    '个人事项（仅作提醒参考，不要展开成主体）：',
    JSON.stringify({
      courses: (facts?.yungu?.coursesToday || []).slice(0, 6).map((course) => ({
        name: course.name, start: course.start, location: course.location,
      })),
      dueAssignments: compactCandidates(candidates)
        .filter((item) => item.kind === 'yungu' || item.kind === 'task' || item.kind === 'promise')
        .slice(0, 5)
        .map((item) => `${item.title}${item.detail ? `（${item.detail}）` : ''}`),
    }),
    '',
    DIGEST_INSTRUCTION,
  );

  try {
    const text = await completeChat({
      modelVar,
      system: DIGEST_SYSTEM_PROMPT,
      user: sections.join('\n'),
      // 推理类模型（如 step-3.7-flash）思考要花 20~60 秒、并吃掉 token 预算：
      // 30 秒/2000 token 会超时或截断（2026-11-24 学校 key 用尽后改用 StepFun 时发现）。
      maxTokens: 4000,
      temperature: 0.4,
      timeoutMs: 120000,
      reasoningEffort: REASONING_EFFORT,
    });
    const cleaned = String(text || '').trim();
    return cleaned.length > 0 ? cleaned.slice(0, 3000) : null;
  } catch (error) {
    console.warn('[dashboard] 早报生成失败:', error?.message || error);
    return null;
  }
}

const SYSTEM_PROMPT = [
  '你在为「张三」编排工作台首页的一屏建议。',
  '你只能使用用户消息里给出的候选事项（candidates），不能编造任何事实、数字、时间、人名或链接。',
  '你的输出必须是一个 JSON 对象，形如 {"blocks":[...]}，不要输出 JSON 之外的任何文字。',
  '',
  '每个 block 的字段：',
  '- type: focus | list | agenda | cta | note',
  '- span: 1~4（横向占几列；整行是 4 列）',
  '- candidates: 引用的候选 id 数组（focus/list/agenda/cta 必须有，note 可省略）',
  '- say: 一句不超过 40 个汉字的人话，说明「为什么现在值得看」，可以整合多个候选',
  '- title: 可选，不超过 16 个汉字',
  '- tone: warn | info | good（默认 info）',
  '- cta: 可选 {label, href}，href 只能取自候选里已有的链接',
  '- steps: 仅 plan 块需要：[{id: 候选id, text: 动作短语（不超过 18 个字、动词开头，如「先交 IELTS 听力」）, minutes: 预计分钟数（5~180 整数，可省略）}]，2~5 步，按建议执行的先后顺序排列',
  '',
  '编排原则：',
  '1. 只挑真正需要现在处理或知道的，宁少勿多；最多 4 个 block。',
  '2. 最紧急的一件事放第一个 block（type=focus，span 2）。',
  '3. 同类或次要的事合并进 list 块（span 2），同类多的时候可以放 6~8 条，用户可以滚动看。',
  '4. say 只能描述该 block 引用的候选里已有的信息，绝不能提未引用候选之外的事（比如某个候选没进来，就不要在 say 里说它）。',
  '5. 如果候选都不重要，就返回 {"blocks":[]}，不要硬凑。',
  '6. 不要输出 metrics 或数字块：指标由系统直接渲染。',
  '7. 当有 2 条以上今天/今晚可以动手的事（作业、看板待办、要回复的钉钉消息、要处理的告警）时，优先给一个 plan 块（span 2）：把这些动作按建议顺序排成清单；每个 step 的 text 只能来自对应候选的 title/detail，不得引入候选之外的事实。',
].join('\n');

const DIGEST_SYSTEM_PROMPT = [
  '你在为「张三」写一条工作台早报，主体是全球 AI 与数码科技新闻。',
  '新闻内容只能来自用户给出的新闻素材，不能编造、补充素材里没有的事件、数字或人名。',
  '英文标题/内容要整理成中文；素材里只是标题没有细节的热点，只客观描述，不要推测细节。',
  '简明科技媒体体：分「重磅事件 / 模型与产品 / 政策与监管」三类整理，重磅在前。',
  '结尾用「今日提醒」一小段，最多两行个人事项（课程/截止/要回复的人），没有就省略。',
  '不要标题党，不要客服腔，不要「以下是早报」之类的开场白。输出 Markdown。',
].join('\n');

const DIGEST_INSTRUCTION = [
  '请用 Markdown 输出今日早报，结构如下：',
  '## 一句话总览',
  '（1~2 句，概括今天 AI/数码圈的主线）',
  '## 重磅事件',
  '## 模型与产品',
  '## 政策与监管',
  '（三个分类小节都可选：素材里有合适条目才保留，没有就整节约掉，不要硬凑。每个保留的小节开头先写一行 **加粗的总结大标题**，一句话点出这个分类今天的主线；大标题下面跟编号条目「1. 2. 3.」，每条一句话、可在句尾标注（来源：TechCrunch AI）。条目只能来自上面的素材，没有细节的热点不要编）',
  '## 今日提醒',
  '（最多两行，用 - 开头，来自个人事项；没有重要事项就写「今天没有需要提前准备的安排。」）',
].join('\n');

export function buildUserPrompt({ candidates, facts, z, recentBlocks }) {
  const payload = {
    now: { date: z.dateStr, weekday: z.weekdayZh, time: z.hm },
    candidates: compactCandidates(candidates),
    context: {
      todayCourses: (facts?.yungu?.coursesToday || []).map((course) => ({
        name: course.name,
        start: course.start,
        end: course.end,
        location: course.location,
      })),
      pendingAssignments: Number(facts?.yungu?.pendingCount || 0),
      openTasks: Number(facts?.tasks?.openCount || 0),
      unreadMail: Number(facts?.mail?.unread || 0),
      budget: facts?.budget?.ok
        ? {
            daily: facts.budget.daily,
            monthly: facts.budget.monthly,
          }
        : null,
      system: facts?.monitor?.ok
        ? { cpu: facts.monitor.cpuPct, mem: facts.monitor.memPct, disk: facts.monitor.diskPct }
        : null,
    },
  };
  if (recentBlocks?.length) payload.previousLayout = recentBlocks;

  return [
    JSON.stringify(payload),
    '',
    '请只输出 JSON，不要解释。',
  ].join('\n');
}

function compactCandidates(candidates) {
  return candidates.map((candidate) => ({
    id: candidate.id,
    kind: candidate.kind,
    title: candidate.title,
    detail: candidate.detail,
    score: candidate.score,
    when: candidate.when,
    href: candidate.href,
    cta: candidate.cta,
  }));
}

/** 模型偶尔会包 ```json 围栏或加一句解释；这里只提取第一个完整 JSON 对象。 */
export function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 严格校验模型输出：块型白名单、候选必须存在、span 收敛、href 只允许站内。
 * 返回 null 表示整份不可用（不部分采用，避免半屏内容突然消失）。
 */
export function sanitizeBlocks(blocks, candidates) {
  if (!Array.isArray(blocks)) return null;
  const known = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const hrefs = new Set(
    candidates.map((candidate) => candidate.href).filter(Boolean),
  );

  const sanitized = [];
  for (const block of blocks.slice(0, MAX_MODEL_BLOCKS)) {
    if (!block || typeof block !== 'object') return null;
    const type = String(block.type || '').trim();
    if (!MODEL_BLOCK_TYPES.has(type)) continue;

    const ids = Array.isArray(block.candidates)
      ? block.candidates.map(String).filter((id) => known.has(id))
      : [];
    // plan 块的引用在 steps 里，不走 candidates 数组。
    if (type !== 'note' && type !== 'plan' && ids.length === 0) continue;

    const say = typeof block.say === 'string' ? block.say.trim().slice(0, 80) : '';
    const title = typeof block.title === 'string' ? block.title.trim().slice(0, 24) : '';

    // plan（行动清单）：steps 里的 id 必须是真实候选，text 兜底取候选标题。
    if (type === 'plan') {
      const steps = [];
      const usedSteps = new Set();
      for (const step of Array.isArray(block.steps) ? block.steps.slice(0, 6) : []) {
        if (!step || typeof step !== 'object') continue;
        const stepId = String(step.id || '');
        if (!known.has(stepId) || usedSteps.has(stepId)) continue;
        usedSteps.add(stepId);
        const fallbackText = String(known.get(stepId).title || '处理这件事').slice(0, 18);
        const text = String(step.text || '').trim().slice(0, 18) || fallbackText;
        const minutes = Number(step.minutes);
        steps.push({
          id: stepId,
          text,
          ...(Number.isFinite(minutes) && minutes >= 5
            ? { minutes: Math.min(180, Math.round(minutes)) }
            : {}),
        });
      }
      // 少于两步就别叫「清单」了，丢弃让模型改用 list。
      if (steps.length < 2) continue;
      sanitized.push({
        id: `m-${sanitized.length + 1}`,
        type,
        span: clampSpan(block.span),
        tone: ['warn', 'info', 'good'].includes(block.tone) ? block.tone : 'info',
        ...(title ? { title } : {}),
        ...(say ? { say } : {}),
        steps,
      });
      continue;
    }

    let cta = null;
    if (block.cta && typeof block.cta === 'object') {
      const href = String(block.cta.href || '').trim();
      if (href.startsWith('/') && !href.startsWith('//')) {
        const label = String(block.cta.label || '打开').trim().slice(0, 12);
        // 模型偶尔会自己补 href：只接受候选里真实存在的链接。
        if (hrefs.size === 0 || hrefs.has(href)) cta = { label, href };
      }
    }

    sanitized.push({
      id: `m-${sanitized.length + 1}`,
      type,
      span: clampSpan(block.span),
      tone: ['warn', 'info', 'good'].includes(block.tone) ? block.tone : 'info',
      ...(title ? { title } : {}),
      ...(say ? { say } : {}),
      ...(ids.length ? { candidates: ids } : {}),
      ...(cta ? { cta } : {}),
    });
  }

  return sanitized;
}

function clampSpan(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 2;
  return Math.max(1, Math.min(4, Math.round(n)));
}
