/**
 * GET  /api/promise-keeper            — 承诺台账列表（看板页 / 监控页读）
 * PATCH /api/promise-keeper           — 手动改状态：{ id, status }（fulfilled | cancelled | open）
 *
 * 状态变更后顺手重写 gbrain 台账页，保持大脑里的事实最新。
 */

import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { syncLedgerPage } from '@/lib/promiseKeeper';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store' };

const STATUSES = ['open', 'fulfilled', 'cancelled'];

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const status = searchParams.getAll('status').filter((s) => STATUSES.includes(s));
  const maker = searchParams.get('maker');

  const where = {};
  if (status.length) where.status = { in: status };
  if (maker === 'self' || maker === 'ai') where.maker = maker;

  try {
    const entries = await prisma.promiseEntry.findMany({
      where,
      orderBy: [{ status: 'asc' }, { dueAt: 'asc' }, { createdAt: 'desc' }],
      take: 200,
    });
    return NextResponse.json({ ok: true, entries }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error.message || '查询失败' },
      { status: 500, headers: NO_STORE },
    );
  }
}

export async function PATCH(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: '请求体不是合法 JSON' }, { status: 400, headers: NO_STORE });
  }
  const id = String(body?.id || '');
  const sourceRef = String(body?.sourceRef || '');
  const status = String(body?.status || '');
  if ((!id && !sourceRef) || !STATUSES.includes(status)) {
    return NextResponse.json(
      { ok: false, error: '需要 id（或 sourceRef）和合法的 status' },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    // sourceRef 不是唯一键：先找到最新一条再改。AI 快速跟进正常会先兑现，
    // 这里主要兜「按 messageId 找到那条直写入账的 AI 承诺」。
    const target = id
      ? await prisma.promiseEntry.findUnique({ where: { id } })
      : await prisma.promiseEntry.findFirst({
          where: { sourceRef, status: 'open' },
          orderBy: { createdAt: 'desc' },
        });
    if (!target) {
      return NextResponse.json({ ok: true, entry: null }, { headers: NO_STORE });
    }
    const entry = await prisma.promiseEntry.update({
      where: { id: target.id },
      data: {
        status,
        fulfilledAt: status === 'fulfilled' ? new Date() : null,
      },
    });
    // 本人的承诺办完了 → 看板任务也标完成（正面修改笔记 frontmatter 的
    // Status 字段，索引器会把 Task 行带上）。
    if (status === 'fulfilled' && entry.taskNotePath) {
      const { read, write } = await import('node:fs/promises');
      const { resolveVaultPath } = await import('@/lib/vault');
      try {
        const full = resolveVaultPath(entry.taskNotePath);
        const raw = await read(full, 'utf-8');
        if (raw.startsWith('---')) {
          const end = raw.indexOf('---', 3);
          if (end > 0) {
            const fm = raw.slice(0, end).replace(/^Status:.*$/m, 'Status: Done');
            await write(full, fm + raw.slice(end), 'utf-8');
          }
        }
      } catch {
        // 笔记可能被挪走，台账状态照样生效
      }
    }
    syncLedgerPage().catch(() => {});
    return NextResponse.json({ ok: true, entry }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error.message || '更新失败' },
      { status: 500, headers: NO_STORE },
    );
  }
}
