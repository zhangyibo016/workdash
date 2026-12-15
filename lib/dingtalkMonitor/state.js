/**
 * lib/monitor/state.js — 运行态：去重、限流计数、审计日志（纯 node，无副作用除文件 IO）。
 *
 * 去重键用 message_id：处理过的消息不再回，重启后也不重来。
 * 限流计数保留最近 7 天，足够算"每天上限"又不至于无限增长。
 * 审计日志是 JSONL，供页面读最近 N 条。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const KEEP_WINDOW_MS = 7 * DAY_MS;
const MAX_HANDLED = 5000;

export function blankState() {
  return {
    version: 1,
    handled: {},
    sends: [],
    // 服务把当前在听的群写进来，状态页据此显示"在监听的群"。
    listeners: [],
    // 心跳：页面据此判断服务是否活着（文件无法直接问进程）。
    heartbeat: null,
    startedAt: null,
    updatedAt: null,
    // 事件总线健康：进程活着不代表在监听，页面靠这个说清"为什么没在听"。
    // busReady  = 总线 socket 已就绪（真正能收事件）
    // anchor    = 当前总线锚定的群 id
    // cooldownUntil = 订阅被服务端限流冷却的截止时间戳（到点前不会重试）
    // lastError = 最近一次订阅/监听失败 { ts, where, message, retryAt }
    health: { busReady: false, anchor: null, cooldownUntil: null, lastError: null },
    // 本服务自己发出去的文本（键是文本本身，值是发送时间戳）。事件总线的回声
    // 可能很久以后才到（重连会重放），内存窗口不够用，必须落盘：只要回声能被
    // 认定为「我们发的」，AI 代发的内容就不会被当成本人手打的承诺。
    sentEchoes: {},
  };
}

export async function loadState(file) {
  if (!file) return blankState();
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    const state = blankState();
    if (parsed && typeof parsed === 'object') {
      if (parsed.handled && typeof parsed.handled === 'object') {
        state.handled = parsed.handled;
      }
      if (Array.isArray(parsed.sends)) {
        state.sends = parsed.sends.map(Number).filter(Number.isFinite);
      }
      if (Array.isArray(parsed.listeners)) {
        state.listeners = parsed.listeners;
      }
      if (parsed.startedAt) state.startedAt = parsed.startedAt;
      // 心跳/publishRuntime 由服务每轮 reconcile 与 30s tick 覆写，恢复旧值不会
      // 让服务误判自己在线；而 app 侧必须读到它才能判断服务是否活着（是否有
      // 新心跳由 status 路由的 90s 新鲜度窗口把关）。
      if (typeof parsed.heartbeat === 'number') state.heartbeat = parsed.heartbeat;
      if (typeof parsed.updatedAt === 'string') state.updatedAt = parsed.updatedAt;
      if (parsed.health && typeof parsed.health === 'object') {
        state.health = { ...state.health, ...parsed.health };
      }
      if (parsed.sentEchoes && typeof parsed.sentEchoes === 'object') {
        state.sentEchoes = parsed.sentEchoes;
      }
    }
    return state;
  } catch {
    return blankState();
  }
}

export async function saveState(file, state) {
  if (!file) return;
  const data = `${JSON.stringify(state)}\n`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    // tmp 文件名带随机后缀：两次并发保存若共用同名 tmp，
    // 第一个 rename 会把文件移走，第二个 rename 就 ENOENT（日志刷"保存失败"）。
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    // rename 偶发 ENOENT（tmp 在写入与改名之间被外部清掉，如挂载层刷新）。
    // 心跳断 90s 前端就报"服务未在线"，所以这里重试几次；仍失败就退化为
    // 直接写目标文件——牺牲一次原子性也要把心跳落下去。
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await fs.writeFile(tmp, data, 'utf8');
        await fs.rename(tmp, file);
        return;
      } catch (error) {
        if (attempt >= 3) {
          try {
            await fs.writeFile(file, data, 'utf8');
            console.error(
              '[monitor] 保存状态失败已重试 3 次，退化为直写目标文件:',
              error.message || error,
            );
            return;
          } catch (finalError) {
            throw finalError;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
  } catch (error) {
    // 状态落盘失败不该让服务停摆：内存里的 state 仍然有效。
    console.error('[monitor] 保存状态失败:', error.message || error);
  }
}

/** 去掉过期的去重记录与限流计数。 */
export function pruneState(state, now = Date.now()) {
  const cutoff = now - KEEP_WINDOW_MS;
  const entries = Object.entries(state.handled).filter(([, ts]) => ts >= cutoff);
  entries.sort((a, b) => b[1] - a[1]);
  state.handled = Object.fromEntries(entries.slice(0, MAX_HANDLED));
  state.sends = state.sends.filter((ts) => ts >= cutoff);
  return state;
}

export function hasHandled(state, messageId) {
  if (!messageId) return false;
  return Boolean(state.handled[messageId]);
}

export function markHandled(state, messageId, now = Date.now()) {
  if (!messageId) return;
  state.handled[messageId] = now;
}

/**
 * 限流检查。`0` 表示不限制。
 * @returns {{ ok: boolean, reason?: string, usedHour: number, usedDay: number }}
 */
export function checkLimit(state, limits, now = Date.now()) {
  const usedHour = state.sends.filter((ts) => ts > now - HOUR_MS).length;
  const usedDay = state.sends.filter((ts) => ts > now - DAY_MS).length;
  const maxHour = Number(limits?.maxPerHour) || 0;
  const maxDay = Number(limits?.maxPerDay) || 0;
  if (maxHour > 0 && usedHour >= maxHour) {
    return { ok: false, reason: 'hour-limit', usedHour, usedDay };
  }
  if (maxDay > 0 && usedDay >= maxDay) {
    return { ok: false, reason: 'day-limit', usedHour, usedDay };
  }
  return { ok: true, usedHour, usedDay };
}

export function recordSend(state, now = Date.now()) {
  state.sends.push(now);
  state.updatedAt = new Date(now).toISOString();
}

/** 追加一条审计记录（JSONL）。失败只告警，不影响主流程。 */
export async function appendAudit(file, entry) {
  if (!file) return;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (error) {
    console.error('[monitor] 写审计日志失败:', error.message || error);
  }
}

/** 读最近 N 条审计（倒序返回，最新在前）。 */
export async function readAudit(file, limit = 100) {
  if (!file) return [];
  try {
    const raw = await fs.readFile(file, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const slice = lines.slice(-Math.max(1, limit));
    const out = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // 跳过不完整的一行
      }
    }
    return out.reverse();
  } catch {
    return [];
  }
}
