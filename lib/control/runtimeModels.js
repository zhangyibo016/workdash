/**
 * lib/control/runtimeModels.js — 运行时模型解析：控制台注册表优先，env 兜底。
 *
 * 全栈的模型选择都收敛到控制台的「模型管理」页（/control，落盘
 * /app/models/models.json，宿主 ~/workdash/control-models/models.json）。
 * 应用侧不该再出现写死的模型名：调用点用这里的解析器拿模型，注册表里
 * 没配对应槽位时才回落到 env / lib/config.js 的默认值，并且只提醒一次，
 * 好让「控制台改了没生效」和「根本没接控制台」这两种情况在日志里能区分开。
 *
 * 读取按 mtime 缓存：控制台保存后下一次调用即生效，不用重启容器，
 * 也不会让每条 LLM 调用都多一次磁盘 IO。
 *
 * 三类解析：
 *   slotTarget(id)        —— 变量 + 模型 + 地址 + 密钥（要求变量填了 base_url）
 *   slotModel(id, fb)     —— 只要模型名（实时语音 / filetrans / FT 实验室）
 *   opencodeModel(id, fb) —— `<变量 id>/<模型名>`，喂给 opencode 服务
 *   embedTarget()         —— gbrain 的嵌入槽位（查询向量必须和索引同模型）
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  gbrainEmbedTarget,
  load,
  workdashOpencodeModel,
  workdashResolve,
  workdashSlot,
} from '@/lib/control/models';

const FILE = path.join(process.env.MODELS_DIR || '/app/models', 'models.json');

let cache = { mtimeMs: -2, reg: null };
const warned = new Set();

/** 当前注册表（按 mtime 缓存；文件缺失/损坏时返回 null）。 */
export function registry() {
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(FILE).mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  if (mtimeMs === cache.mtimeMs) return cache.reg;
  let reg = null;
  try {
    reg = load();
  } catch {
    reg = null;
  }
  cache = { mtimeMs, reg };
  return reg;
}

function noteFallback(slotId, fallback) {
  const key = slotId + ':' + fallback;
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(
    `[models] 控制台未配置「${slotId}」槽位，本次沿用兜底值 ${fallback}；` +
      '在 /control 的模型管理里选变量即可统一管理',
  );
}

/**
 * 需要地址与密钥的槽位（会议摘要 / 轻任务 / 云端转写）。
 * @returns {{ model: string, baseUrl: string, apiKey: string, varId: string } | null}
 */
export function slotTarget(slotId) {
  const reg = registry();
  if (!reg) return null;
  const resolved = workdashResolve(reg, slotId);
  if (!resolved) return null;
  const ref = workdashSlot(reg, slotId);
  return { ...resolved, varId: (ref && ref.varId) || '' };
}

/**
 * 只要模型名的槽位。注册表没配就返回 fallback（并提醒一次）。
 * @param {string} slotId
 * @param {string} [fallback]
 * @returns {string}
 */
export function slotModel(slotId, fallback = '') {
  const reg = registry();
  const slot = reg ? workdashSlot(reg, slotId) : null;
  const model = String((slot && slot.model) || '').trim();
  if (model) return model;
  if (fallback) noteFallback(slotId, fallback);
  return fallback;
}

/**
 * 模型名 + 变量地址/密钥（地址可为空，例如实时语音由边车自己的通道决定）。
 * @returns {{ model: string, baseUrl: string, apiKey: string, varId: string } | null}
 */
export function slotRef(slotId) {
  const reg = registry();
  const slot = reg ? workdashSlot(reg, slotId) : null;
  if (!slot || !slot.model) return null;
  return {
    model: slot.model,
    baseUrl: slot.baseUrl,
    apiKey: slot.apiKey,
    varId: slot.varId,
  };
}

/**
 * opencode 代理用的模型串：`<变量 id>/<模型名>`。
 * @param {string} slotId
 * @param {string} [fallback]
 * @returns {string}
 */
export function opencodeModel(slotId, fallback = '') {
  const reg = registry();
  const model = reg ? workdashOpencodeModel(reg, slotId) : null;
  if (model) return model;
  if (fallback) noteFallback(slotId, fallback);
  return fallback;
}

/**
 * gbrain 嵌入槽位：WorkDash 侧做语义检索时必须和索引用同一个模型。
 * @returns {{ model: string, baseUrl: string, apiKey: string, varId: string } | null}
 */
export function embedTarget() {
  const reg = registry();
  return reg ? gbrainEmbedTarget(reg) : null;
}

/** 测试用：清掉 mtime 缓存与「只提醒一次」的记录。 */
export function __resetCache() {
  cache = { mtimeMs: -2, reg: null };
  warned.clear();
}
