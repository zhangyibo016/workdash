#!/usr/bin/env node
/**
 * services/ft-lab/agent.js — 微调训练场流水线代理（设计为自包含，不 import app lib/）。
 *
 * 状态机：queued → expand → discover → crawl → score → build → train → evaluate → done
 * 每个 tick 领取一个 active 任务、推进一小步（chunked，重启安全），无人工审核环节，
 * 质量由「LLM 打分阈值 + 规模上限」护栏代替。
 *
 * 热挂载运行：改本文件后 `docker compose restart ft-lab` 即生效（mail-bridge 同款）。
 */

const crypto = require('node:crypto');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

// ─── config ────────────────────────────────────────────────────────────────
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('[ft] DATABASE_URL missing');
  process.exit(1);
}
// 模型网关：控制台注册表优先，env 兜底。
// models.json 在 ft-lab 容器内以 /models 只读挂载（compose），每次 LLM 调用前
// 重读 —— 控制台改变量或槽位立即生效，不用重启本服务。
// 解析顺序（与 lib/control/runtimeModels.js 一致）：
//   workdash.ft_llm / workdash.ft_judge 槽位（变量给出地址+密钥+模型）
//   → FT_LLM_VARIABLE 指定的变量 → env。
function readRegistry() {
  try {
    const dir = process.env.MODELS_DIR || '/models';
    return JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'));
  } catch {}
  return null;
}

function resolveVarTarget(preferred, reg = readRegistry()) {
  const vars = reg?.variables || {};
  let v = vars[preferred];
  if (!v) {
    for (const val of Object.values(vars)) {
      if (String(val?.label || '') === preferred) { v = val; break; }
    }
  }
  if (v?.base_url && v?.api_key) {
    return { baseUrl: String(v.base_url).replace(/\/+$/, ''), apiKey: String(v.api_key), model: String(v.model || '') };
  }
  return null;
}

/** 控制台槽位 → { baseUrl, apiKey, model }；没配槽位返回 null。 */
function slotTarget(slotId, reg = readRegistry()) {
  const ref = reg?.workdash?.[slotId];
  if (!ref?.var) return null;
  const v = (reg?.variables || {})[ref.var];
  if (!v) return null;
  const model = String(ref.model || '').trim() || String(v.model || '').trim();
  if (!model) return null;
  return {
    baseUrl: String(v.base_url || '').replace(/\/+$/, ''),
    apiKey: String(v.api_key || ''),
    model,
  };
}

function llmTarget() {
  const slot = slotTarget('ft_llm');
  const target = (slot?.baseUrl && slot?.apiKey ? slot : null) ||
    resolveVarTarget(process.env.FT_LLM_VARIABLE || 'school');
  return {
    base: target?.baseUrl ||
      (process.env.MEETING_LLM_BASE_URL || 'https://api.example.com/v1').replace(/\/+$/, ''),
    key: target?.apiKey || process.env.MEETING_LLM_API_KEY || '',
  };
}

// 2026-10-15 网关下架 qwen3.7/3.8-flash，兜底改 deepseek-v4.1-flash；
// 真正的选择在控制台（workdash.ft_llm / workdash.ft_judge），这里只是没配时的默认。
function llmModel() {
  return slotTarget('ft_llm')?.model || process.env.FT_LLM_MODEL || 'deepseek-v4.1-flash';
}

function judgeModel() {
  return slotTarget('ft_judge')?.model || process.env.FT_JUDGE_MODEL || 'deepseek-v4.1-flash';
}
const FT_ROOT = process.env.FT_ROOT || '/ft';
const SERVE_URL = process.env.FT_SERVE_URL || 'http://ft-serve:3010';
const TICK_MS = Number(process.env.FT_TICK_MS || 5000);
// 浏览器 UA：自建 UA 字符串在长时间批量搜索后会被 bing 限流（fetch failed / connect timeout）
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const LLM_CALL_CAP = Number(process.env.FT_LLM_CALL_CAP || 1500); // 每任务调用上限（预算护栏）
const PUSH_URL = process.env.FT_PUSH_URL || 'http://app:3001/api/push/send'; // 报警 → WorkDash Web Push

const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });

const DEFAULTS = {
  max_docs: 300,
  target_samples: 80,
  quality_min: 7,
  depth: 1,
  base_model: 'Qwen2.5-0.5B-Instruct',
  epochs: 3,
  lr: 0.0002,
  lora_r: 16,
  lora_alpha: 32,
  auto_train: true,
  seed_urls: [],
  max_len: 512,        // 训练截断长度 128|256|512|1024（越长越慢越吃内存）
  eval_ratio: 0.1,    // 评测集占比
  judge_n: 15,        // A/B 评测样本数
  auto_serve: true,   // 评测后保持新模型在线（false=评测完恢复原模型）
  llm_cap: 0,         // 本任务 LLM 调用上限（0=用全局 FT_LLM_CALL_CAP）
};

// ─── helpers ───────────────────────────────────────────────────────────────
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

async function log(taskId, stage, message, level = 'info') {
  try {
    await pool.query(
      'INSERT INTO ft_stage_logs (task_id, stage, level, message) VALUES ($1,$2,$3,$4)',
      [taskId, stage, level, message.slice(0, 2000)],
    );
  } catch (e) {
    console.error('[ft] log failed:', e.message);
  }
}

async function setStage(task, stage, extra = {}) {
  await pool.query(
    `UPDATE ft_tasks SET stage=$2, status=$3, stage_state=$4::jsonb, updated_at=now() WHERE id=$1`,
    [task.id, stage, extra.status || task.status, JSON.stringify({ ...task.stage_state, ...(extra.stage_state || {}) })],
  );
  await log(task.id, stage, `stage → ${stage}`);
  return { ...task, stage, status: extra.status || task.status, stage_state: { ...task.stage_state, ...(extra.stage_state || {}) } };
}

function failTask(task, message) {
  return pool.query(`UPDATE ft_tasks SET status='failed', error=$2, updated_at=now() WHERE id=$1`, [task.id, message]);
}

let llmCalls = 0; // per-process since last reset; task counter persisted in stage_state
let modelFallback = null; // 网关下架默认模型（403 unknown_model_denied）时自动发现的可用模型
async function discoverModel() {
  try {
    const { base: LLM_BASE, key: LLM_KEY } = llmTarget();
    const res = await fetch(`${LLM_BASE}/models`, { headers: { authorization: `Bearer ${LLM_KEY}` }, signal: AbortSignal.timeout(10_000) });
    const j = await res.json();
    const ids = (j.data || []).map((m) => m.id).filter((id) => !/embedding|rerank/i.test(id));
    modelFallback = ids.find((id) => /(flash|glm|deepseek|qwen)/i.test(id)) || ids[0] || null;
  } catch { modelFallback = null; }
  console.log(`[ft] llm model fallback -> ${modelFallback || 'NONE'}`);
  return modelFallback;
}
async function chat(messages, opts = {}) {
  const { temperature = 0.6, maxTokens = 900, reasoningEffort } = opts;
  const { base: LLM_BASE, key: LLM_KEY } = llmTarget();
  if (!LLM_KEY) throw new Error('MEETING_LLM_API_KEY missing（控制台 school 变量或 env 均未配置）');
  llmCalls += 1;
  let model = modelFallback || opts.model || llmModel();
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(`${LLM_BASE}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${LLM_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens, ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}) }),
      signal: AbortSignal.timeout(90_000),
    });
    if (res.ok) {
      const data = await res.json();
      const m = data.choices?.[0]?.message;
      // 推理模型偶发把答案写进 reasoning_content 而 content 为空：回退取 reasoning（extractJson 会从中抠 JSON）
      const text = m && ((m.content && String(m.content).trim()) ? m.content : (m.reasoning_content || ''));
      if (!text) {
        // 网关高压下偶发 200 空响应（choices 空/message 空）：当瞬态重试
        if (attempt < 5) { await sleep(5_000); continue; }
        throw new Error(`llm 空响应: ${JSON.stringify(data).slice(0, 120)}`);
      }
      return text;
    }
    const body = (await res.text()).slice(0, 200);
    // 网关 429（并发限流）与 5xx 都是瞬态：退避重试，别让整阶段静默降级（task4 教训）
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(15_000); continue; }
    // 默认模型被网关下架：发现可用模型并整体切换（2026-10-15 qwen 全下架教训）
    if (res.status === 403 && body.includes('unknown_model_denied') && attempt < 4) {
      const alt = await discoverModel();
      if (alt && alt !== model) { model = alt; continue; }
    }
    throw new Error(`llm ${res.status}: ${body}`);
  }
}

function extractJson(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1] : text;
  const start = body.search(/[[{]/);
  if (start === -1) throw new Error('no json in reply');
  for (let end = body.length; end > start; end -= 1) {
    try { return JSON.parse(body.slice(start, end)); } catch { /* keep shrinking */ }
  }
  throw new Error('bad json');
}

async function bumpLlmBudget(task, n = 1) {
  const used = Number(task.stage_state.llm_used || 0) + n;
  await pool.query(
    `UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{llm_used}',$2::jsonb) WHERE id=$1`,
    [task.id, String(used)],
  );
  task.stage_state.llm_used = used;
  const cap = Number(task.params?.llm_cap) || LLM_CALL_CAP; // 每任务可自定义预算
  if (used > cap) {
    await pool.query(`UPDATE ft_tasks SET status='paused', error=$2 WHERE id=$1`, [task.id, `LLM 调用预算上限 ${cap}，已暂停（可在任务里确认后继续）`]);
    await log(task.id, 'guard', `LLM call cap ${cap} reached; paused`, 'warn');
    return true; // paused
  }
  return false;
}

// ─── http fetch + robots ───────────────────────────────────────────────────
const robotsCache = new Map(); // domain -> {disallow:[], ok, at}
async function robotsAllowed(url) {
  const u = new URL(url);
  const base = `${u.protocol}//${u.host}`;
  let r = robotsCache.get(base);
  if (!r || Date.now() - r.at > 6 * 3600_000) {
    r = { disallow: [], ok: true, at: Date.now() };
    try {
      const res = await fetch(`${base}/robots.txt`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const txt = await res.text();
        let applies = false;
        for (const line of txt.split('\n')) {
          const l = line.trim();
          if (/^user-agent:/i.test(l)) applies = /(\*|ftlab|workdash)/i.test(l);
          else if (applies && /^disallow:/i.test(l)) {
            const p = l.split(':')[1]?.trim();
            if (p && p !== '/') r.disallow.push(p);
          }
        }
      }
    } catch { /* assume allowed on timeout */ }
    robotsCache.set(base, r);
  }
  if (!r.ok) return false;
  return !r.disallow.some((p) => u.pathname.startsWith(p));
}

const domainLast = new Map(); // 每域 ≥1.2s 间隔
async function politeFetch(url) {
  const host = new URL(url).host;
  const wait = (domainLast.get(host) || 0) + 1200 - Date.now();
  if (wait > 0) await sleep(wait);
  domainLast.set(host, Date.now());
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6' },
    signal: AbortSignal.timeout(25_000),
  });
  domainLast.set(host, Date.now());
  return res;
}

// 中文老站大量用 GBK/GB2312/Big5，res.text() 按 UTF-8 读会全文乱码（质检误判+语料报废）。
// 依响应头或 HTML 前 4KB 的 meta charset 选择解码器。
async function decodeHtml(res) {
  const buf = await res.arrayBuffer();
  const probe = new TextDecoder('utf-8', { fatal: false }).decode(buf.slice(0, 4096));
  const m = (res.headers.get('content-type') || '').match(/charset=([\w-]+)/i)
    || probe.match(/charset=["']?([\w-]+)/i);
  const cs = m ? m[1].toLowerCase() : 'utf-8';
  try {
    if (/^(gb2312|gbk|gb18030)$/.test(cs)) return new TextDecoder('gbk').decode(buf);
    if (/^big5$/.test(cs)) return new TextDecoder('big5').decode(buf);
  } catch { /* decoder 不可用则回退 utf-8 */ }
  return new TextDecoder('utf-8', { fatal: false }).decode(buf);
}

// 去掉 Bing 跳转链接
function resolveBingUrl(href) {
  try {
    const u = new URL(href);
    if (u.host.includes('bing.com') && u.searchParams.get('u')) {
      let real = u.searchParams.get('u');
      if (real.startsWith('a1')) real = real.slice(2);
      const decoded = Buffer.from(real.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      if (/^https?:\/\//.test(decoded)) return decoded;
    }
  } catch { /* keep href */ }
  return href;
}

// ─── stage: expand（关键词扩充）───────────────────────────────────────────
// LLM 扩展失败/返回空时的内置兜底：老牌范文网站对任何中文文案类都有覆盖
const FALLBACK_SEEDS = ['https://www.diyifanwen.com/', 'https://www.ruiwen.com/', 'https://www.oh100.com/', 'https://www.51test.net/', 'https://www.fanwen.com/'];

async function stageExpand(task) {
  const p = { ...DEFAULTS, ...task.params };
  const round = Number(task.stage_state?.rediscover_rounds || 0);
  let queries = [task.topic];
  let seeds = p.seed_urls.map(String);
  if (llmTarget().key) {
    try {
      await bumpLlmBudget(task);
      const rehint = round
        ? `\n\n注意：这是第 ${round + 1} 轮补充收集，上一轮搜到的页面大多跑题或重复。请给出与之前明显不同的查询角度：换同义表述、换具体场景词（如放假/假期安排/校历/家长群通知/开学时间）、换不同类型站点。之前已用过的查询（不要重复）：${(task.stage_state.last_queries || []).slice(0, 10).join('、')}`
        : '';
      const out = await chat(
        [{ role: 'user', content: `我要为微调大模型收集「${task.topic}」这个类别的中文网页语料。
只输出 JSON：{"queries": ["12~20个搜索引擎查询词，覆盖该主题的多种子话题，多用「范文」「模板」「示例」等指向文章页的词；其中3~5个加上 site: 前缀定向到你确知收录该类文章的中国内容站（如范文网/教育门户的对应栏目）"], "seed_sites": ["3~6个该主题的老牌范文网 URL：优先给确知的一级栏目页（形如 https://www.diyifanwen.com/fanwen/tongzhi/ 的栏目路径），不确定就给域名根（diyifanwen.com、ruiwen.com、oh100.com、51test.net、fanwen.com、baogao.com 等）。不要虚构带长数字的文章页，不要视频站/百科/问答社区"]}${rehint}` }],
        { temperature: 0.8, maxTokens: 3000, reasoningEffort: 'none' }, // 实测 gateway 支持 reasoning_effort:none：思考 0 字符直出 JSON
      );
      const json = extractJson(out);
      if (Array.isArray(json.queries) && json.queries.length) queries = json.queries.slice(0, 20).map(String);
      if (Array.isArray(json.seed_sites)) seeds = [...seeds, ...json.seed_sites.map(String)];
    } catch (e) {
      await log(task.id, 'expand', `LLM 扩展失败，退回主题原句：${e.message}`, 'warn');
    }
  }
  // 兜底：无种子给内置范文站；查询太少用主题核心词派生变体（否则 discover 只剩 2 条秒烧光 — task4 教训）
  if (!seeds.length) seeds = [...FALLBACK_SEEDS];
  const core = String(task.topic).split(/[（(，,、。]/)[0].trim();
  if (queries.length < 4 && core) {
    for (const suf of ['范文', '模板', '示例']) {
      const q = `${core} ${suf}`;
      if (!queries.includes(q)) queries.push(q);
    }
  }
  await pool.query(
    `UPDATE ft_tasks SET stage='discover', stage_state=jsonb_set(jsonb_set(stage_state,'{queries}',$2::jsonb),'{seed_urls_final}',$3::jsonb), updated_at=now() WHERE id=$1`,
    [task.id, JSON.stringify(queries), JSON.stringify(seeds)],
  );
  task.stage_state.queries = queries;
  task.stage_state.seed_urls_final = seeds;
  await log(task.id, 'expand', `${round ? `重搜第 ${round + 1} 轮：` : ''}queries=${queries.length} seeds=${seeds.length}`);
  return task;
}

// ─── stage: discover（必应搜索 + sitemap 种子）────────────────────────────
// 训练语料无价值或反爬严重的来源，直接不进队列
const SKIP_HOSTS = /(bilibili\.com|iqiyi\.com|youku\.com|v\.qq\.com|mgtv\.com|douyin\.com|xiaohongshu\.com|163\.com\/dy|weixin\.qq\.com|baijiahao|baike\.baidu|mbd\.baidu|health\.baidu|zhihu\.com|toutiao\.com|yuketang\.cn|x\.com|x-sou\.com|duanju|短剧)/;
function usefulUrl(href) {
  if (!/^https?:\/\//.test(href)) return false;
  try {
    const u = new URL(href);
    if (SKIP_HOSTS.test(u.host + u.pathname)) return false;
    if (u.pathname === '/' || /\/(video|tv|live|shorts)\/?$/.test(u.pathname)) return false;
    if (u.pathname.endsWith('.pdf') || u.pathname.endsWith('.jpg') || u.pathname.endsWith('.png')) return false;
    return true;
  } catch { return false; }
}

// 多引擎回退：bing 被限流时换 360/百度。只收可直连的文章链接。
const SEARCH_ENGINES = [
  {
    name: 'bing',
    url: (q, first) => `https://cn.bing.com/search?q=${encodeURIComponent(q)}&count=20&first=${first || 1}`,
    extract: ($) => {
      const out = [];
      $('li.b_algo h2 a[href^="http"]').each((_i, a) => out.push({ url: resolveBingUrl($(a).attr('href')), title: $(a).text().trim() }));
      return out;
    },
  },
  {
    name: 'so360',
    url: (q) => `https://www.so.com/s?q=${encodeURIComponent(q)}`,
    extract: ($) => {
      const out = [];
      $('li.res-list h3 a[href], .result h3 a[href]').each((_i, a) => {
        let h = $(a).attr('href') || '';
        if (h.startsWith('//')) h = 'https:' + h;
        if (h.startsWith('http')) out.push({ url: h, title: $(a).text().trim() });
      });
      return out;
    },
  },
  {
    name: 'baidu',
    url: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`,
    extract: ($) => {
      const out = [];
      $('h3 a[href]').each((_i, a) => {
        let h = $(a).attr('href') || '';
        if (h.startsWith('//')) h = 'https:' + h;
        if (h.startsWith('http')) out.push({ url: h, title: $(a).text().trim() });
      });
      return out;
    },
  },
];

async function discoverOnce(query, first) {
  for (const eng of SEARCH_ENGINES) {
    try {
      const res = await politeFetch(eng.url(query, first));
      if (!res.ok) continue;
      const html = await res.text(); // 搜索引擎均为 utf-8
      const cheerio = require('cheerio');
      const $ = cheerio.load(html);
      const direct = [];
      const wrapped = [];
      for (const c of eng.extract($)) {
        if (!c.url) continue;
        // 360/百度结果多为 302 跳转包装：单独收集，下面解包
        if (/\/link\?|\/redirect\?|baidu\.php/.test(c.url)) { wrapped.push(c); continue; }
        if (!/bing\.com|microsoft\.com|so\.com|baidu\.com/.test(c.url) && usefulUrl(c.url)) direct.push(c);
      }
      const out = direct;
      for (const w of wrapped.slice(0, 6)) { // 每查询最多解包 6 条，保持礼貌
        try {
          const r = await politeFetch(w.url);
          const real = r.url && !/so\.com|baidu\.com|bing\.com/.test(r.url) ? r.url : null;
          if (real && usefulUrl(real)) out.push({ url: real, title: w.title });
        } catch { /* 跳转失败忽略 */ }
      }
      if (out.length) return out.map((c) => ({ ...c, source: `search:${eng.name}` }));
    } catch { /* 换下一个引擎 */ }
  }
  return [];
}

// 从类主题抽关键词（无空格中文用 3-gram 兜底）
function topicKeywords(topic) {
  const parts = String(topic).split(/[\s，。、；：（）()／/]+/).filter((x) => x.length >= 2).slice(0, 10);
  const kws = new Set();
  for (const p of parts) {
    if (p.length <= 6) kws.add(p);
    for (let i = 0; i + 3 <= p.length && kws.size < 40; i++) kws.add(p.slice(i, i + 3));
  }
  return [...kws];
}

// 范文/文档站的首页与栏目列表页：抽同域文章深链，并把栏目页挑出来继续下探。
// （搜索引擎头部常是站点首页；真正的范文文章藏在一二级栏目里，如 /fanwen/tongzhi/）
function sameDomainArticleLinks(html, baseUrl, keywords = []) {
  const cheerio = require('cheerio');
  const $ = cheerio.load(html);
  let base;
  try { base = new URL(baseUrl); } catch { return { articles: [], categories: [] }; }
  const hostRoot = base.hostname.replace(/^www\./, '');
  const seen = new Set();
  const matched = [];
  const rest = [];
  const categories = [];
  $('a[href]').each((_i, a) => {
    if (seen.size >= 500) return false;
    let u;
    try { u = new URL($(a).attr('href'), baseUrl); } catch { return; }
    if (!/^https?:$/.test(u.protocol)) return;
    if (u.hostname.replace(/^www\./, '') !== hostRoot) return;
    const p = u.pathname;
    if (seen.has(u.href)) return;
    seen.add(u.href);
    if (/\.(jpg|png|gif|css|js|ico|zip|pdf)$/i.test(p)) return;
    const title = $(a).text().trim();
    const segs = p.split('/').filter(Boolean);
    const looksCategory = segs.length >= 1 && segs.length <= 2 && !/\d{5,}/.test(p) && !/\.\w{2,5}$/.test(p);
    const hit = keywords.some((k) => title.includes(k));
    // 栏目页：命中主题的入队下探（深度优先命中），未命中的也不进文章池，避免噪声
    if (looksCategory) {
      if (hit && title.length >= 2 && categories.length < 10) categories.push({ url: u.href, title });
      return;
    }
    if (title.length < 4) return; // 短文本多为导航
    if (segs.length < 2) return;
    (hit ? matched : rest).push(u.href);
  });
  // 命中主题的文章排前；首页留极少量尾巴，栏目页完全不留（避免整站噪声挤爆抓取与质检预算）
  const baseDepth = base.pathname.split('/').filter(Boolean).length;
  const arts = [...new Set(matched)].slice(0, 50);
  const tail = baseDepth >= 1 ? [] : [...new Set(rest)].slice(0, 6);
  return {
    articles: [...arts, ...tail],
    categories: [...new Map(categories.map((c) => [c.url, c])).values()].slice(0, 6),
  };
}

async function parseSitemapRoot(html) {
  const urls = [...html.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1]);
  const isIndex = /<sitemapindex/i.test(html);
  return { urls, isIndex };
}

async function stageDiscover(task) {
  const st = task.stage_state;
  const p = { ...DEFAULTS, ...task.params };
  let cursor = Number(st.discover_cursor || 0);
  const queue = [...(st.discover_queue || [])];

  if (cursor === 0 && (!st.queries || !st.queries.length)) return stageExpand(task);

  // 一次性初始化候选清单：queries 各搜两轮 + 种子站 sitemap
  if (!st.discover_queue) {
    cursor = 0; // 队列重建 = 游标必须归零（防止并发/重置后旧游标越过新队列，把发现阶段整体跳过）
    const queueInit = (st.seed_urls_final || []).slice(0, 6).map((s) => ({ kind: 'sitemap', url: s }));
    for (const query of st.queries || []) {
      queueInit.push({ kind: 'search', url: query, first: 1 });
      queueInit.push({ kind: 'search', url: query, first: 11 });
    }
    queue.push(...queueInit);
    await pool.query(
      `UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{discover_queue}',$2::jsonb) WHERE id=$1`,
      [task.id, JSON.stringify(queue)],
    );
    task.stage_state.discover_queue = queue;
  }

  if (cursor >= queue.length) {
    const have = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND status='stored'`, [task.id]);
    if (have.rows[0].n >= Math.min(40, p.max_docs / 4) || (st.discover_round || 0) >= 1) {
      return setStage(task, 'crawl');
    }
    // 不够就先爬现有的
    return setStage(task, 'crawl');
  }

  const item = queue[cursor];
  cursor += 1;
  try {
    let candidates = [];
    if (item.kind === 'search') {
      candidates = await discoverOnce(item.url, item.first);
    } else if (item.kind === 'sitemap') {
      const res = await politeFetch(item.url);
      if (res.ok) {
        const html = await decodeHtml(res);
        if (/<urlset|<sitemapindex/i.test(html)) {
          const { urls, isIndex } = parseSitemapRoot(html);
          const capped = urls.slice(0, 40);
          if (isIndex) {
            // 子 sitemap 继续排队（限 3 个）
            const sub = urls.filter((u) => !candidates.some((c) => c.url === u)).slice(0, 3)
              .map((u) => ({ kind: 'sitemap', url: u }));
            const full = [...(task.stage_state.discover_queue || []), ...sub,
              ...capped.filter((u) => !isIndex).map((u) => ({ kind: 'page', url: u }))];
            await pool.query(
              `UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{discover_queue}',$2::jsonb) WHERE id=$1`,
              [task.id, JSON.stringify(full)],
            );
          } else {
            candidates = capped.map((u) => ({ url: u, source: 'sitemap' }));
            const rest = urls.slice(40, 200).map((u) => ({ kind: 'page', url: u }));
            const full = [...(task.stage_state.discover_queue || []), ...rest];
            await pool.query(
              `UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{discover_queue}',$2::jsonb) WHERE id=$1`,
              [task.id, JSON.stringify(full)],
            );
          }
        } else if (/<rss|<feed/i.test(html)) {
          const links = [...html.matchAll(/<link[^>]*href="(http[^"]+)"/gi)].map((m) => m[1]);
          const titles = [...html.matchAll(/<title>([^<]+)<\/title>/gi)].map((m) => m[1]);
          candidates = links.slice(0, 30).map((u, i) => ({ url: u, title: titles[i + 1] || '', source: 'rss' }));
        } else {
          // 普通站点首页/栏目页：抽同域文章深链进候选；命中主题的栏目页入队下探（深度≤2、队列≤260，防 BFS 爆炸）
          const { articles, categories } = sameDomainArticleLinks(html, item.url, topicKeywords(task.topic));
          candidates = articles.map((u) => ({ url: u, source: 'site' }));
          const depth = Number(item.depth || 0);
          const maxDepth = Math.min(3, Math.max(1, Number(p.depth) || 1)) + 1; // depth 参数 1-3 → 下探上限 2-4
          const extra = depth < maxDepth && queue.length < 260
            ? categories.filter((c) => c.url !== item.url).slice(0, 4).map((c) => ({ kind: 'sitemap', url: c.url, depth: depth + 1 }))
            : [];
          if (extra.length) {
            const full = [...queue, ...extra];
            await pool.query(
              `UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{discover_queue}',$2::jsonb) WHERE id=$1`,
              [task.id, JSON.stringify(full)],
            );
          }
        }
      }
    } else if (item.kind === 'page') {
      candidates = [{ url: item.url, source: 'sitemap' }];
    }

    let inserted = 0;
    for (const c of candidates) {
      if (!/^https?:\/\//.test(c.url)) continue;
      const r = await pool.query(
        `INSERT INTO ft_docs (task_id, url, domain, title, source) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
        [task.id, c.url.slice(0, 500), (() => { try { return new URL(c.url).host; } catch { return null; } })(), (c.title || '').slice(0, 300), c.source],
      );
      inserted += r.rowCount;
    }
    // 顺便给 URL 去重（同内容不同页由 content_hash 兜底）
    await pool.query(`UPDATE ft_docs SET status='dup' WHERE id NOT IN (SELECT min(id) FROM ft_docs WHERE task_id=$1 GROUP BY url) AND task_id=$1`, [task.id]);
    // 本项成功：清零连续失败计数
    await pool.query(`UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{discover_fails}','0'::jsonb) WHERE id=$1`, [task.id]);
  } catch (e) {
    await log(task.id, 'discover', `${item.url} 失败: ${e.message}`, 'warn');
    // 连续失败熔断：出口 IP 被搜索引擎限流时快速止损，而不是烧穿整个队列
    const fails = Number(st.discover_fails || 0) + 1;
    await pool.query(
      `UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{discover_fails}',$2::jsonb) WHERE id=$1`,
      [task.id, JSON.stringify(fails)],
    );
    if (fails >= 20) {
      await failTask(task, `连续 ${fails} 次抓取失败（疑似本机出口 IP 被搜索引擎限流）。歇一会儿在面板点重试即可`);
      return null;
    }
    // 仅搜索项重回队尾（站点抓取失败多为永久性），最多重试 1 次
    if (item.kind === 'search' && (item.attempts || 0) < 1) {
      queue.push({ ...item, attempts: (item.attempts || 0) + 1 });
      await pool.query(
        `UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{discover_queue}',$2::jsonb) WHERE id=$1`,
        [task.id, JSON.stringify(queue)],
      );
    }
  }

  const totalStored = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND status <> 'dup'`, [task.id]);
  const stageState = {
    discover_cursor: cursor,
    discovered: totalStored.rows[0].n,
  };
  await pool.query(
    `UPDATE ft_tasks SET stage_state=stage_state||$2::jsonb, updated_at=now() WHERE id=$1`,
    [task.id, JSON.stringify(stageState)],
  );
  task.stage_state = { ...task.stage_state, ...stageState };

  if (task.stage_state.discovered >= p.max_docs) return setStage(task, 'crawl');
  if (cursor < queue.length) {
    // 候选不足时追加翻页搜索：最多 2 轮、队列硬顶 160（防 BFS 与搜索配额烧穿）
    const rounds = Number(task.stage_state.discover_pages_round || 0);
    if (task.stage_state.discovered < p.max_docs && cursor % 6 === 0 && rounds < 2 && queue.length < 160) {
      const first = 11 + rounds * 10;
      const extra = (task.stage_state.queries || []).slice(0, 10).map((query) => ({ kind: 'search', url: query, first }));
      const full = [...queue, ...extra];
      await pool.query(
        `UPDATE ft_tasks SET stage_state=jsonb_set(jsonb_set(stage_state,'{discover_queue}',$2::jsonb),'{discover_pages_round}',$3::jsonb) WHERE id=$1`,
        [task.id, JSON.stringify(full), JSON.stringify(rounds + 1)],
      );
      task.stage_state.discover_pages_round = rounds + 1;
      task.stage_state.discover_queue = full;
    }
    return task; // 下一 tick 继续
  }
  return setStage(task, 'crawl');
}

// ─── stage: crawl（抓取 + readability 抽取）───────────────────────────────
async function stageCrawl(task) {
  const p = { ...DEFAULTS, ...task.params };
  const rows = await pool.query(
    `SELECT id, url FROM ft_docs WHERE task_id=$1 AND status='stored' AND md_text IS NULL ORDER BY id LIMIT 6`,
    [task.id],
  );
  if (!rows.rowCount) {
    const pending = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND status='stored' AND md_text IS NULL`, [task.id]);
    const got = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND md_text IS NOT NULL`, [task.id]);
    if (got.rows[0].n >= p.target_samples || !pending.rows[0].n) return setStage(task, 'score', { stage_state: { crawled: got.rows[0].n } });
    return task;
  }

  const cheerio = require('cheerio');
  for (const row of rows.rows) {
    const doc = { id: row.id, url: row.url };
    try {
      if (!(await robotsAllowed(doc.url))) {
        await pool.query(`UPDATE ft_docs SET status='dropped', drop_reason='robots' WHERE id=$1`, [doc.id]);
        continue;
      }
      const res = await politeFetch(doc.url);
      const ctype = res.headers.get('content-type') || '';
      if (!res.ok || !/html/i.test(ctype)) {
        await pool.query(`UPDATE ft_docs SET status='error', drop_reason=$2 WHERE id=$1`, [doc.id, `http ${res.status} ${ctype.slice(0, 40)}`]);
        continue;
      }
      const html = await decodeHtml(res);
      if (html.length > 3_000_000) throw new Error('page too big');
      const rawPath = path.join(FT_ROOT, 'raw', `${sha1(doc.url)}.html`);
      fs.mkdirSync(path.dirname(rawPath), { recursive: true });
      fs.writeFileSync(rawPath, html);

      const { JSDOM } = require('jsdom');
      const { Readability } = require('@mozilla/readability');
      const TurndownService = require('turndown');
      const dom = new JSDOM(html, { url: doc.url });
      const article = new Readability(dom.window.document).parse();
      if (!article || !article.content || norm(article.textContent).length < 120) {
        throw new Error('readability empty');
      }
      const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
      const md = turndown.turndown(article.content).slice(0, 60_000);
      const hash = sha1(norm(md).toLowerCase());
      const dup = await pool.query(
        `SELECT id FROM ft_docs WHERE content_hash=$1 AND task_id=$2 AND id<>$3`,
        [hash, task.id, doc.id],
      );
      if (dup.rowCount) {
        await pool.query(`UPDATE ft_docs SET status='dup', drop_reason='content', content_hash=$2 WHERE id=$1`, [doc.id, hash]);
        continue;
      }
      await pool.query(
        `UPDATE ft_docs SET md_text=$2, title=COALESCE(NULLIF($3,''),title), char_count=$4, content_hash=$5, raw_path=$6, status='extracted', updated_at=now() WHERE id=$1`,
        [doc.id, md, (article.title || '').trim(), md.length, hash, rawPath],
      );
    } catch (e) {
      await pool.query(`UPDATE ft_docs SET status='error', drop_reason=$2 WHERE id=$1`, [doc.id, String(e.message).slice(0, 200)]);
    }
  }

  const stats = await pool.query(
    `SELECT count(*) FILTER (WHERE md_text IS NOT NULL)::int AS ok,
            count(*) FILTER (WHERE status='stored' AND md_text IS NULL)::int AS remain
     FROM ft_docs WHERE task_id=$1`,
    [task.id],
  );
  const { ok, remain } = stats.rows[0];
  await pool.query(
    `UPDATE ft_tasks SET stage_state = jsonb_set(jsonb_set(stage_state,'{crawled}',$2::jsonb),'{crawl_remain}',$3::jsonb) WHERE id=$1`,
    [task.id, JSON.stringify(ok), JSON.stringify(remain)],
  );
  if (ok >= p.max_docs || (ok > 0 && remain === 0)) return setStage(task, 'score', { stage_state: { crawled: ok } });
  // 爬够了就转下一阶段（评分在后台继续，build 只等 passed 数量到 target）
  if (ok >= p.target_samples * 2) return setStage(task, 'score');
  return task;
}

// ─── stage: score（LLM 质检打分，阈值取舍）────────────────────────────────
async function stageScore(task) {
  const p = { ...DEFAULTS, ...task.params };
  const rows = await pool.query(
    `SELECT id, title, left(md_text, 1600) AS head, drop_reason FROM ft_docs
     WHERE task_id=$1 AND status='extracted' AND quality_score IS NULL ORDER BY id LIMIT 6`,
    [task.id],
  );
  if (!rows.rowCount) {
    const left = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND status='extracted'`, [task.id]);
    if (left.rows[0].n) return task; // 防御性：不该发生
    const unCrawled = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND status='stored' AND md_text IS NULL`, [task.id]);
    if (unCrawled.rows[0].n) return setStage(task, 'crawl'); // 还有存货没爬：回补
    return setStage(task, 'build');
  }
  for (const d of rows.rows) {
    if (await bumpLlmBudget(task)) return task;
    try {
      const out = await chat(
        [{ role: 'user', content: `你是语料质检员。评估这篇网页正文作为「${task.topic}」类别微调语料的价值，按 4 维（主题契合、信息密度、行文完整度、可模仿性）综合 0-10 打分。\n判分基准：只要属于该类别的**正常范文/示例文章**，即便没覆盖全部子话题也应给 7-8；结构完整、语言自然的高质量范文给 9-10；明显跑题、乱码、纯导航/广告页给 0-3。\n正文前段：\n《${d.title || '无题'}》\n${d.head.replace(/\s+/g, ' ').slice(0, 1400)}\n\n只输出 JSON：{"score": <整数>, "reason": "<15字以内>"}` }],
        { temperature: 0.1, maxTokens: 2000, reasoningEffort: 'none' }, // 关思考：reasoning 偶发 6k 字符烧光 token→空 content
      );
      const j = extractJson(out);
      const score = Math.max(0, Math.min(10, Number(j.score)));
      if (Number.isFinite(score)) {
        await pool.query(
          `UPDATE ft_docs SET quality_score=$2, status=$3, drop_reason=$4, updated_at=now() WHERE id=$1`,
          [d.id, score, score >= p.quality_min ? 'passed' : 'dropped', score >= p.quality_min ? null : `score<${p.quality_min}: ${String(j.reason || '').slice(0, 60)}`],
        );
      } else throw new Error('score NaN');
    } catch (e) {
      // 瞬时故障（网关 429/下架切换）不该永久丢弃语料：失败 <3 次留在队列重试，≥3 次才兜底取中
      const prev = parseInt((d.drop_reason || '').match(/打分失败x(\d+)/)?.[1] || '0', 10);
      const n = prev + 1;
      if (n >= 3) {
        await pool.query(`UPDATE ft_docs SET quality_score=5, status=CASE WHEN 5>=$2 THEN 'passed' ELSE 'dropped' END, drop_reason='打分失败3次取中' WHERE id=$1`, [d.id, p.quality_min <= 5 ? 5 : 6]);
      } else {
        await pool.query(`UPDATE ft_docs SET drop_reason=$2 WHERE id=$1`, [d.id, `打分失败x${n}: ${String(e.message).slice(0, 60)}`]);
      }
      await log(task.id, 'score', `doc ${d.id} 打分失败(${n}/3): ${e.message}`, 'warn');
    }
  }
  const done = await pool.query(`SELECT count(*)::int AS scored FROM ft_docs WHERE task_id=$1 AND quality_score IS NOT NULL`, [task.id]);
  await pool.query(`UPDATE ft_tasks SET stage_state = jsonb_set(stage_state,'{scored}',$2::jsonb) WHERE id=$1`, [task.id, JSON.stringify(done.rows[0].scored)]);
  task.stage_state.scored = done.rows[0].scored;

  const passed = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND status='passed'`, [task.id]);
  const unneeded = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND status='extracted'`, [task.id]);
  if (passed.rows[0].n >= p.target_samples && !unneeded.rows[0].n) return setStage(task, 'build');
  if (passed.rows[0].n >= Math.ceil(p.target_samples * 1.5)) {
    // 通过数已经够了：剩余未打分的全部放弃，别再花网关额度
    await pool.query(`UPDATE ft_docs SET status='dropped', drop_reason='够用即停' WHERE task_id=$1 AND status='extracted'`, [task.id]);
    await pool.query(`UPDATE ft_tasks SET stage='crawl' WHERE id=$1 AND stage='crawl' AND (SELECT count(*) FROM ft_docs WHERE task_id=$1 AND status='stored')=0`, [task.id]);
    return setStage(task, 'build');
  }
  const crawlLeft = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND status='stored'`, [task.id]);
  if (!unneeded.rows[0].n && !crawlLeft.rows[0].n) {
    // 通过数远低于目标：别急着 build 失败——自动换一批来源重搜一次（task7 教训：首轮全是跑题页+重复）
    const cap = p.llm_cap || 1500;
    if (
      passed.rows[0].n < Math.max(3, Math.ceil(p.target_samples * 0.2)) &&
      (task.stage_state.rediscover_rounds || 0) < 1 &&
      (task.stage_state.llm_used || 0) < cap * 0.7
    ) {
      const st2 = {
        ...task.stage_state,
        rediscover_rounds: (task.stage_state.rediscover_rounds || 0) + 1,
        last_queries: task.stage_state.queries || [],
        queries: null,
        seed_urls_final: null,
        discover_queue: null,
        discover_cursor: 0,
      };
      await pool.query(
        `UPDATE ft_tasks SET stage='discover', stage_state=$2::jsonb, error=NULL, updated_at=now() WHERE id=$1`,
        [task.id, JSON.stringify(st2)],
      );
      await log(task.id, 'score', `通过仅 ${passed.rows[0].n} 篇（目标 ${p.target_samples}）：自动重搜第 ${st2.rediscover_rounds} 轮，换一批来源`);
      return task;
    }
    return setStage(task, 'build');
  }
  return task;
}

// ─── stage: build（SFT 合成 / CPT 打包）───────────────────────────────────
async function ensureDataset(task) {
  if (task.dataset_id) return task.dataset_id;
  const r = await pool.query(
    `INSERT INTO ft_datasets (task_id, name, mode) VALUES ($1,$2,$3) RETURNING id`,
    [task.id, `${task.topic.slice(0, 40)} · ${task.mode} · ${new Date().toLocaleDateString('zh-CN')}`, task.mode],
  );
  const id = r.rows[0].id;
  await pool.query(`UPDATE ft_tasks SET dataset_id=$2 WHERE id=$1`, [task.id, id]);
  task.dataset_id = id;
  return id;
}

async function stageBuild(task) {
  const p = { ...DEFAULTS, ...task.params };
  const datasetId = await ensureDataset(task);
  const existing = await pool.query(
    `SELECT count(*)::int AS n FROM ft_samples WHERE dataset_id=$1 AND is_eval=false AND COALESCE(canary,false)=false`,
    [datasetId],
  );
  if (existing.rows[0].n >= p.target_samples) return finishBuild(task, datasetId);

  // 从已通过的 docs 逐篇合成
  const usedDocIds = (task.stage_state.build_doc_ids || []).map(Number);
  const doc = await pool.query(
    `SELECT id, title, md_text FROM ft_docs WHERE task_id=$1 AND status='passed' AND id <> ALL($2::bigint[]) ORDER BY quality_score DESC NULLS LAST, id LIMIT 1`,
    [task.id, usedDocIds.length ? usedDocIds : [0]],
  );
  if (!doc.rowCount) return finishBuild(task, datasetId); // 语料用完
  const d = doc.rows[0];

  if (task.mode === 'cpt' || task.mode === 'hybrid') {
    const chunks = String(d.md_text).split(/\n{2,}/).filter((x) => x.length > 240).slice(0, 8);
    for (const c of chunks) {
      await pool.query(
        `INSERT INTO ft_samples (dataset_id, kind, text, doc_id) VALUES ($1,'cpt',$2,$3)`,
        [datasetId, c.slice(0, 2400), d.id],
      );
    }
  }
  if (task.mode === 'sft' || task.mode === 'hybrid') {
    if (await bumpLlmBudget(task)) return task;
    const body = String(d.md_text).slice(0, 4000);
    try {
      const out = await chat(
        [{ role: 'user', content: `以下是「${task.topic}」类别的语料。基于它写 3 条训练用指令数据（严格取材，不得虚构正文外事实）。只输出 JSON 数组：
[{"instruction":"…","output":"…"}]，instruction 是用户请求，output 是该类别风格的理想回答（120-400字）。
《${d.title || ''}》
${body}` }],
        { temperature: 0.85, maxTokens: 3000 }, // 合成长文+reasoning 余量
      );
      const j = extractJson(out);
      const items = Array.isArray(j) ? j : Array.isArray(j.items) ? j.items : [];
      let added = 0;
      for (const it of items.slice(0, 3)) {
        const q = String(it.instruction || '').trim();
        const a = String(it.output || '').trim();
        if (q.length >= 6 && a.length >= 20) {
          await pool.query(
            `INSERT INTO ft_samples (dataset_id, kind, messages, doc_id, meta) VALUES ($1,'sft',$2::jsonb,$3,$4::jsonb)`,
            [datasetId, JSON.stringify([{ role: 'user', content: q }, { role: 'assistant', content: a }]), d.id, JSON.stringify({ topic: task.topic })],
          );
          added += 1;
        }
      }
      if (!added) throw new Error('no valid items');
    } catch (e) {
      await log(task.id, 'build', `doc ${d.id} 合成失败跳过: ${String(e.message).slice(0, 120)}`, 'warn');
    }
  }

  await pool.query(
    `UPDATE ft_tasks SET stage_state=jsonb_set(stage_state,'{build_doc_ids}',$2::jsonb) WHERE id=$1`,
    [task.id, JSON.stringify([...usedDocIds, Number(d.id)].slice(-400))],
  );
  const cnt = await pool.query(
    `SELECT count(*)::int AS n FROM ft_samples WHERE dataset_id=$1`,
    [datasetId],
  );
  if (cnt.rows[0].n >= p.target_samples * 1.2) return finishBuild(task, datasetId);
  return task;
}

async function finishBuild(task, datasetId) {
  const p = { ...DEFAULTS, ...task.params };
  // 切分：eval_ratio（默认 10%）评测；评测集一半做金丝雀、一半留 holdout loss 对比
  await pool.query(
    `UPDATE ft_samples SET is_eval=true WHERE id IN (
       SELECT id FROM ft_samples WHERE dataset_id=$1 ORDER BY random() LIMIT GREATEST(5, ceil($2::numeric * $3::numeric)::int))`,
    [datasetId, (await pool.query('SELECT count(*)::int AS n FROM ft_samples WHERE dataset_id=$1', [datasetId])).rows[0].n,
      Math.min(0.5, Math.max(0.05, Number(p.eval_ratio) || 0.1))],
  );
  await pool.query(
    `UPDATE ft_samples SET canary=true WHERE id IN (
       SELECT id FROM ft_samples WHERE dataset_id=$1 AND is_eval=true ORDER BY random()
       LIMIT GREATEST(2, ceil((SELECT count(*) FROM ft_samples WHERE dataset_id=$1 AND is_eval=true) * 0.5)::int))`,
    [datasetId],
  );
  const counts = await pool.query(
    `SELECT count(*) FILTER (WHERE NOT is_eval)::int AS train, count(*) FILTER (WHERE is_eval)::int AS eval FROM ft_samples WHERE dataset_id=$1`,
    [datasetId],
  );
  const { train, eval: evalN } = counts.rows[0];
  if (!train) {
    await failTask(task, '数据集为空（语料不足或全被阈值过滤）');
    await log(task.id, 'build', 'empty dataset → failed', 'error');
    return null;
  }
  await pool.query(
    `UPDATE ft_datasets SET sample_count=$2, eval_count=$3, status='ready' WHERE id=$1`,
    [datasetId, train, evalN],
  );
  await log(task.id, 'build', `dataset ready: train=${train} eval=${evalN}`);
  if (!p.auto_train) return setStage(task, 'done', { status: 'done', stage_state: { auto_train: false, dataset_id: datasetId } });
  // 入队训练
  const run = await pool.query(
    `INSERT INTO ft_runs (task_id, dataset_id, base_model, lora, epochs, learning_rate, max_len, status)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,'queued') RETURNING id`,
    [task.id, datasetId, p.base_model, JSON.stringify({ r: p.lora_r, alpha: p.lora_alpha }), p.epochs, p.lr,
      [128, 256, 512, 1024].includes(Number(p.max_len)) ? Number(p.max_len) : 512],
  );
  await pool.query(`UPDATE ft_tasks SET run_id=$2 WHERE id=$1`, [task.id, run.rows[0].id]);
  return setStage(task, 'train', { stage_state: { run_id: run.rows[0].id } });
}

// ─── stage: train（等 python worker 完成）─────────────────────────────────
async function stageTrain(task) {
  const run = await pool.query(`SELECT status, adapter_path, eval_result FROM ft_runs WHERE id=$1`, [task.run_id]);
  if (!run.rowCount) return setStage(task, 'evaluate');
  const r = run.rows[0];
  if (r.status === 'queued' || r.status === 'running' || r.status === 'crashed') return task;
  if (r.status === 'failed') {
    await failTask(task, `训练失败: ${(r.eval_result?.error || '未知').slice(0, 300)}`);
    return null;
  }
  return setStage(task, 'evaluate');
}

// ─── stage: evaluate（A/B judge vs 网关同规模参考）+ 报告 ─────────────────
async function stageEvaluate(task) {
  const p = { ...DEFAULTS, ...task.params };
  const judgeN = Math.min(30, Math.max(3, Number(p.judge_n) || 15));
  const samples = await pool.query(
    `SELECT s.messages FROM ft_samples s WHERE s.dataset_id=$1 AND s.is_eval=true AND s.kind='sft' LIMIT $2`,
    [task.dataset_id, judgeN],
  );
  // 先把本 run 的模型置为 serving（serve_worker 轮询热加载），judge 才有「回答A」可取
  const modelRow = await pool.query(`SELECT id, name FROM ft_models WHERE run_id=$1`, [task.run_id]);
  let prevServingId = null;
  if (modelRow.rowCount) {
    const prev = await pool.query('SELECT id FROM ft_models WHERE serving=true AND id <> $1', [modelRow.rows[0].id]);
    prevServingId = prev.rowCount ? Number(prev.rows[0].id) : null;
    await pool.query('UPDATE ft_models SET serving=false');
    await pool.query('UPDATE ft_models SET serving=true WHERE id=$1', [modelRow.rows[0].id]);
    const want = modelRow.rows[0].name;
    const deadline = Date.now() + 150_000;
    for (;;) {
      try {
        const h = await (await fetch(`${SERVE_URL}/health`, { signal: AbortSignal.timeout(5000) })).json();
        if (h.ok && h.model === want) break;
      } catch { /* serve 加载中/重启 */ }
      if (Date.now() > deadline) { await log(task.id, 'evaluate', 'serve 未就绪，judge 跳过', 'warn'); break; }
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  let win = 0;
  let n = 0;
  const notes = [];
  for (const row of samples.rows) {
    const userMsg = (row.messages || []).find((m) => m.role === 'user');
    if (!userMsg) continue;
    try {
      const fine = await fetchJsonOrThrow(`${SERVE_URL}/v1/chat/completions`, {
        model: 'fine-tuned',
        messages: [{ role: 'user', content: userMsg.content }],
        max_tokens: 400,
        temperature: 0.7,
      }, 120_000);
      if (!fine.trim()) throw new Error('serve 返回空回答');
      const ref = await chat([{ role: 'user', content: userMsg.content }], { temperature: 0.7, maxTokens: 1600 });
      await bumpLlmBudget(task);
      const verdict = await chat(
        [{ role: 'user', content: `用户请求：${userMsg.content}\n\n回答A：${fine}\n\n回答B：${ref}\n\n哪个回答更符合「${task.topic}」这一类别的风格与信息质量？只输出 JSON：{"winner":"A|B|tie"}` }],
        { model: judgeModel(), temperature: 0, maxTokens: 2000, reasoningEffort: 'none' },
      );
      const w = extractJson(verdict).winner;
      n += 1;
      if (w === 'A') win += 1;
      if (w === 'tie') win += 0.5;
    } catch (e) {
      notes.push(String(e.message).slice(0, 80));
      break; // serve 没起来就跳过 judge
    }
  }
  const winRate = n ? Number(((win / n) * 100).toFixed(1)) : null;
  await pool.query(
    `UPDATE ft_models SET judge=jsonb_set(judge,'{win_rate}',$2::jsonb) FROM ft_runs r WHERE r.id=ft_models.run_id AND r.task_id=$1`,
    [task.id, String(winRate ?? 0)],
  );
  if (n) await pool.query(
    `UPDATE ft_models SET judge=jsonb_set(judge,'{n}',$2::jsonb) FROM ft_runs r WHERE r.id=ft_models.run_id AND r.task_id=$1`,
    [task.id, String(n)],
  );

  // 报告落 /ft/reports 并指回面板
  const runRow = await pool.query(`SELECT * FROM ft_runs WHERE id=$1`, [task.run_id]);
  const run = runRow.rows[0] || {};
  const passedRow = await pool.query(`SELECT count(*)::int AS n FROM ft_docs WHERE task_id=$1 AND status='passed'`, [task.id]);
  const report = buildReport(task, run, { winRate, n, notes, passed: passedRow.rows[0].n });
  const reportPath = path.join(FT_ROOT, 'reports', `task-${task.id}.md`);
  try { fs.writeFileSync(reportPath, report); } catch { /* report 尽力而为 */ }
  await pool.query(
    `UPDATE ft_tasks SET stage='done', status='done',
       stage_state = jsonb_set(jsonb_set(stage_state,'{report_path}',$2::jsonb),'{judge_n}',$3::jsonb),
       updated_at=now() WHERE id=$1`,
    [task.id, JSON.stringify(reportPath.replace(FT_ROOT, '/ft')), JSON.stringify(n)],
  );
  await log(task.id, 'evaluate', `judge n=${n} win_rate=${winRate ?? 'n/a'}%`);
  // auto_serve=false：评测完把在线位还给原模型（新模型留在模型仓，手动可上线）
  if (modelRow.rowCount && p.auto_serve === false) {
    await pool.query('UPDATE ft_models SET serving=false WHERE id=$1', [modelRow.rows[0].id]);
    if (prevServingId) await pool.query('UPDATE ft_models SET serving=true WHERE id=$1', [prevServingId]);
    await log(task.id, 'evaluate', 'auto_serve=false：已恢复原在线模型，新模型未上线', 'info');
  }
  return null; // done
}

async function fetchJsonOrThrow(url, body, timeoutMs = 30_000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`serve ${res.status}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

function buildReport(task, run, { winRate, n, notes, passed }) {
  const ss = task.stage_state || {};
  const lines = [
    `# 微调任务报告 — ${task.topic}`,
    ``,
    `- 完成时间：${nowIso()}`,
    `- 模式：${task.mode} · 基座：${run.base_model || '?'}`,
    `- 语料：发现 ${ss.discovered || 0} 篇 / 抽取 ${ss.crawled || 0} 篇 / 质检通过 ${passed ?? ss.scored ?? 0} 篇`,
    `- 数据集：训练 ${run.dataset_id ? '见 ft_datasets#' + run.dataset_id : '?'}（LLM 调用 ${ss.llm_used || 0} 次）`,
    `- 训练：status=${run.status} · 最终 loss=${run.progress?.loss ?? '—'} · 吞吐=${run.progress?.tok_s ?? '—'} tok/s`,
    `- holdout：${run.eval_result?.holdout_loss ?? '—'}（基线 ${run.eval_result?.base_loss ?? '—'}）`,
    `- judge：vs 网关参考回答，胜率高点更优 → **${winRate ?? '跳过'}% (n=${n})**`,
    notes.length ? `- judge 跳过原因：${notes.join('; ')}` : '',
    ``,
    `模型在 ft_models（run#${run.id}），面板「模型仓」里点「上线」由 ft-serve 接管推理。`,
  ];
  return lines.filter(Boolean).join('\n');
}

// ─── tick ──────────────────────────────────────────────────────────────────
const STAGES = {
  expand: stageExpand,
  discover: stageDiscover,
  crawl: stageCrawl,
  score: stageScore,
  build: stageBuild,
  train: stageTrain,
  evaluate: stageEvaluate,
};

// 机器健康让路：整机负载或内存水位恶化时，流水线本 tick 什么都不做（含爬取/打分/训练派发），
// 把 CPU/IO/内存优先还给宿主业务。阈值比训练门控宽松——爬虫本身是 IO 型。
const AGENT_LOAD_RATIO = Number(process.env.FT_AGENT_LOAD_RATIO || 1.2); // 收紧：爬取/质检侧更早让路
const AGENT_MEM_FLOOR_MB = Number(process.env.FT_AGENT_MEM_FLOOR_MB || 1600);
let lastYieldLog = 0;
function machineYield() {
  const cores = os.cpus().length || 4;
  const load1 = os.loadavg()[0];
  const freeMb = Math.round(os.freemem() / 1048576);
  const ratio = load1 / cores;
  if (ratio >= AGENT_LOAD_RATIO || freeMb < AGENT_MEM_FLOOR_MB) {
    if (Date.now() - lastYieldLog > 60000) {
      lastYieldLog = Date.now();
      console.log(`[ft] machine busy (load ${ratio.toFixed(2)}x, free ${freeMb}MB) -> yield this tick`);
    }
    return true;
  }
  return false;
}

// ─── 资源监视器（agent 侧）：critical 报警转发 Web Push + 训练心跳哨 ───────
let lastAlarmId = 0;

async function monitorPass() {
  // ① 新 critical 报警 → WorkDash 推送（train_worker 与本函数都会写 ft_alarms）
  const fresh = await pool.query(
    `SELECT id, kind, message FROM ft_alarms WHERE id > $1 AND level='critical' ORDER BY id LIMIT 3`,
    [lastAlarmId],
  );
  for (const a of fresh.rows) {
    lastAlarmId = Number(a.id);
    fetch(PUSH_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: `⚠️ 微调训练场报警 · ${a.kind}`, body: String(a.message).slice(0, 140), url: '/fine-tune' }),
      signal: AbortSignal.timeout(8000),
    }).catch(() => { /* 推送尽力而为（未配 VAPID 时静默） */ });
  }
  // ② 心跳哨：running 但采样断流 >3min → 容器被杀/worker 挂死（本次 E2E 前就丢过 2 小时无人知晓）
  const stale = await pool.query(
    `SELECT r.id AS run_id, r.task_id, COALESCE(MAX(m.ts), r.started_at) AS last_beat
       FROM ft_runs r LEFT JOIN ft_metrics m ON m.run_id = r.id
      WHERE r.status='running'
      GROUP BY r.id, r.task_id, r.started_at, r.created_at
     HAVING COALESCE(MAX(m.ts), r.started_at) < now() - interval '3 minutes'`,
  );
  for (const s of stale.rows) {
    const dup = await pool.query(
      `SELECT 1 FROM ft_alarms WHERE run_id=$1 AND kind='heartbeat-lost' AND created_at > now() - interval '10 minutes'`,
      [s.run_id],
    );
    if (dup.rowCount) continue;
    await pool.query(
      `INSERT INTO ft_alarms (task_id, run_id, kind, level, message)
       VALUES ($1,$2,'heartbeat-lost','critical','训练采样断流超 3 分钟：ft-train 容器可能退出或挂死，查 docker ps / docker logs workdash-ft-train')`,
      [s.task_id, s.run_id],
    );
    // 自愈：断流 >5min 基本可断定 worker 没了（容器被 OOM 杀/整机卡死后重启），
    // 转 crashed 让新 worker 从 checkpoint 续训（run3 孤儿实证：running 状态没人捞）
    if (s.last_beat && new Date(s.last_beat) < new Date(Date.now() - 5 * 60_000)) {
      await pool.query(
        `UPDATE ft_runs SET status='crashed', error='心跳断流>5min，自动转 crashed 续训' WHERE id=$1 AND status='running'`,
        [s.run_id],
      );
      await log(s.task_id, 'train', '监视器自愈：run 心跳断流 >5min，已转 crashed 等待 checkpoint 续训', 'warn');
    }
  }
  // ③ 机器过载自动让路事件 → 报警（worker 已存 checkpoint 回队，等空闲自动续）
  const paused = await pool.query(
    `SELECT r.id AS run_id, r.task_id FROM ft_runs r
      WHERE r.status='queued' AND r.progress->>'phase'='paused-machine'
        AND NOT EXISTS (SELECT 1 FROM ft_alarms a
                         WHERE a.run_id=r.id AND a.kind='machine-stress-pause'
                           AND a.created_at > now() - interval '30 minutes')`,
  );
  for (const p of paused.rows) {
    await pool.query(
      `INSERT INTO ft_alarms (task_id, run_id, kind, level, message)
       VALUES ($1,$2,'machine-stress-pause','critical','机器过载：训练已自动存 checkpoint 让路，负载回落后自动续训')`,
      [p.task_id, p.run_id],
    );
  }
}

async function tick() {
  await monitorPass().catch((e) => console.error('[ft] monitor:', e.message?.slice(0, 120)));
  if (machineYield()) return;
  const task = await pool.query(
    `SELECT * FROM ft_tasks WHERE status='active' AND stage <> 'done' ORDER BY id LIMIT 1`,
  );
  if (!task.rowCount) return;
  const t = task.rows[0];
  const fn = STAGES[t.stage];
  if (!fn) {
    if (t.stage === 'queued') {
      const r = await setStage(t, 'expand');
      return STAGES.expand(r);
    }
    await log(t.id, t.stage, `unknown stage ${t.stage}`, 'warn');
    return;
  }
  try {
    await fn(t);
  } catch (e) {
    console.error(`[ft] task ${t.id} stage ${t.stage} error:`, e.message?.slice(0, 300));
    await log(t.id, t.stage, `异常: ${String(e.message).slice(0, 400)}`, 'error');
    const errs = Number(t.stage_state.stage_errors || 0) + 1;
    await pool.query(
      `UPDATE ft_tasks SET stage_state = jsonb_set(stage_state,'{stage_errors}',$2::jsonb) WHERE id=$1`,
      [t.id, JSON.stringify(errs)],
    );
    if (errs >= 12) await failTask(t, `连续异常 ${errs} 次: ${String(e.message).slice(0, 200)}`);
  }
}

(async () => {
  console.log('[ft] agent up', { FT_ROOT, LLM_BASE: llmTarget().base, SERVE_URL });
  try {
    const seed = await pool.query('SELECT COALESCE(MAX(id),0)::int AS m FROM ft_alarms');
    lastAlarmId = seed.rows[0].m; // 重启不轰炸历史报警
  } catch { /* 表可能尚未迁移 */ }
  for (;;) {
    try { await tick(); } catch (e) { console.error('[ft] tick:', e.message); }
    await sleep(TICK_MS);
  }
})().catch((e) => { console.error('[ft] fatal', e); process.exit(1); });
