/**
 * lib/mcp/tools/promiseKeeper.js — 承诺台账（promise-keeper）。
 *
 * 触发词「我答应过谁什么」「这周有没有欠人的」：promise_keeper_list 按
 * maker/状态/时间窗查台账；兑现与否的口径变更走 promise_keeper_update
 * （只改台账状态；本人承诺联动的看板任务由 API 侧同步标完成）。
 */

import prisma from '@/lib/db';
import { defineTool } from './index.js';

const STATUSES = ['open', 'fulfilled', 'cancelled'];
const MAKERS = ['self', 'ai'];

const DAY_MS = 24 * 60 * 60 * 1000;

function isoOrNull(d) {
  return d ? new Date(d).toISOString() : null;
}

async function listPromises(args) {
  const where = {};
  const status = STATUSES.includes(args.status) ? args.status : 'open';
  where.status = args.status === 'all' ? undefined : status;
  if (MAKERS.includes(args.maker)) where.maker = args.maker;

  const windowDays = Number(args.windowDays);
  if (Number.isFinite(windowDays) && windowDays > 0) {
    where.createdAt = { gte: new Date(Date.now() - windowDays * DAY_MS) };
  }
  if (args.overdueOnly) {
    where.dueAt = { lt: new Date() };
  }
  if (args.counterparty) {
    where.counterparty = { contains: String(args.counterparty) };
  }

  const limit = Math.min(Number(args.limit) || 50, 200);
  const entries = await prisma.promiseEntry.findMany({
    where,
    orderBy: [{ status: 'asc' }, { dueAt: 'asc' }, { createdAt: 'desc' }],
    take: limit,
  });

  const now = Date.now();
  return {
    count: entries.length,
    truncated: entries.length >= limit,
    promises: entries.map((e) => ({
      id: e.id,
      maker: e.maker === 'ai' ? 'ai（监控代发）' : '我本人',
      counterparty: e.counterparty || '（未识别）',
      task: e.task,
      quote: e.quote,
      dueAt: isoOrNull(e.dueAt),
      dueKnown: e.dueKnown,
      overdue:
        e.status === 'open' && e.dueAt ? new Date(e.dueAt).getTime() < now : false,
      status: e.status,
      source:
        e.source === 'minutes'
          ? `AI 听记：${e.conversationTitle || e.sourceRef || ''}`
          : e.source === 'manual'
            ? '手工录入'
            : `钉钉：${e.conversationTitle || ''}`,
      kanbanTask: e.taskNotePath,
      createdAt: isoOrNull(e.createdAt),
    })),
  };
}

async function updatePromise(args) {
  const id = String(args.id || '').trim();
  const status = String(args.status || '').trim();
  if (!STATUSES.includes(status)) {
    throw new Error(`status 必须是 ${STATUSES.join(' | ')}`);
  }
  const target = await prisma.promiseEntry.findUnique({ where: { id } });
  if (!target) throw new Error(`承诺不存在：${id}`);
  const entry = await prisma.promiseEntry.update({
    where: { id },
    data: {
      status,
      fulfilledAt: status === 'fulfilled' ? new Date() : null,
    },
  });
  // 本人承诺办完 → 看板任务笔记的 Status 一并改掉（让看板和台账一致）。
  if (status === 'fulfilled' && entry.taskNotePath) {
    try {
      const { readFile, writeFile } = await import('node:fs/promises');
      const { resolveVaultPath } = await import('@/lib/vault');
      const full = resolveVaultPath(entry.taskNotePath);
      const raw = await readFile(full, 'utf-8');
      if (raw.startsWith('---')) {
        const end = raw.indexOf('---', 3);
        if (end > 0) {
          await writeFile(
            full,
            raw.slice(0, end).replace(/^Status:.*$/m, 'Status: Done') + raw.slice(end),
            'utf-8',
          );
        }
      }
    } catch {
      // 笔记可能被挪走，台账状态照样生效
    }
  }
  // gbrain 台账页由 API 侧 worker 周期重写；这里不阻塞。
  import('@/lib/promiseKeeper')
    .then((m) => m.syncLedgerPage().catch(() => {}))
    .catch(() => {});
  return { ok: true, id: entry.id, status: entry.status };
}

export const promiseKeeperTools = [
  defineTool({
    name: 'promise_keeper_list',
    description:
      '查承诺台账：谁在什么时候答应过谁什么（来源：钉钉聊天 + AI 听记自动抽取）。' +
      '「我答应过谁什么」→ maker=self, status=open；「这周有没有欠人的」→ ' +
      'maker=self, status=open, windowDays=7；「有没有逾期没办的」→ overdueOnly=true。',
    inputSchema: {
      properties: {
        maker: { type: 'string', enum: ['self', 'ai'], description: 'self=我承诺的，ai=监控 AI 代发的' },
        status: { type: 'string', enum: ['open', 'fulfilled', 'cancelled', 'all'], description: '默认 open' },
        windowDays: { type: 'number', description: '只看最近 N 天入账的' },
        overdueOnly: { type: 'boolean', description: '只看到期未办的' },
        counterparty: { type: 'string', description: '按对方称呼模糊过滤' },
        limit: { type: 'number', description: '默认 50，最多 200' },
      },
    },
    handler: listPromises,
  }),
  defineTool({
    name: 'promise_keeper_update',
    description: '改一条承诺的状态（办完了 fulfilled / 不算了 cancelled）。',
    inputSchema: {
      properties: {
        id: { type: 'string', description: 'promise_keeper_list 返回的 id' },
        status: { type: 'string', enum: ['fulfilled', 'cancelled', 'open'] },
      },
      required: ['id', 'status'],
    },
    handler: updatePromise,
  }),
];
