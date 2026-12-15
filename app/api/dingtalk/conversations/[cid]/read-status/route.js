import { execFile } from 'node:child_process';
import { NextResponse } from 'next/server';
import { query } from '@/lib/dingtalk/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE = { 'Cache-Control': 'no-store' };
// Path to the dws CLI (https://github.com/DingTalk-Real-AI/dingtalk-workspace-tool).
const DWS_PATH = process.env.DWS_PATH || 'dws';
const MAX_IDS = 20;
const SELF_OPEN_ID = process.env.DINGTALK_SELF_OPEN_ID || null;

function dwsJson(args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(
      DWS_PATH,
      args,
      {
        timeout,
        env: { ...process.env, HOME: process.env.HOME || '/root' },
      },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function summarize(memberList) {
  const recipients = memberList.filter(
    (member) => !SELF_OPEN_ID || member.openDingTalkId !== SELF_OPEN_ID,
  );
  const readTotal = recipients.length;
  const readCount = recipients.filter(
    (member) => member.readStatus === 'READ',
  ).length;
  let readStatus = null;
  if (readTotal > 0) {
    if (readCount === readTotal) readStatus = 'read';
    else if (readCount === 0) readStatus = 'unread';
    else readStatus = 'partial';
  }
  return { readStatus, readCount, readTotal };
}

/**
 * POST /api/dingtalk/conversations/[cid]/read-status
 * Body: { messageIds: string[] } — messages sent by the current user.
 * Reads DingTalk per-message read receipts via dws, caches them on
 * dingtalk_messages, and returns the computed status per message.
 */
export async function POST(request, context) {
  try {
    const { cid } = await context.params;
    const openConversationId = decodeURIComponent(cid);
    const body = await request.json().catch(() => ({}));
    const messageIds = Array.isArray(body?.messageIds)
      ? body.messageIds.filter((id) => typeof id === 'string' && id).slice(0, MAX_IDS)
      : [];

    if (!openConversationId || messageIds.length === 0) {
      return NextResponse.json({ statuses: {} }, { headers: NO_STORE });
    }

    const statuses = {};
    for (const messageId of messageIds) {
      const data = await dwsJson([
        'chat',
        '+messages-read-status',
        '--conversation-id',
        openConversationId,
        '--message-id',
        messageId,
      ]);
      const memberList = data?.result?.memberReadStatusList;
      if (!Array.isArray(memberList) || memberList.length === 0) continue;

      const { readStatus, readCount, readTotal } = summarize(memberList);
      if (!readStatus) continue;

      statuses[messageId] = { readStatus, readCount, readTotal };
      await query(
        `UPDATE dingtalk_messages
            SET read_status = $2,
                read_count = $3,
                read_total = $4,
                read_checked_at = NOW()
          WHERE open_message_id = $1`,
        [messageId, readStatus, readCount, readTotal],
      );
    }

    return NextResponse.json({ statuses }, { headers: NO_STORE });
  } catch (error) {
    console.error('[dingtalk/read-status]', error);
    return NextResponse.json(
      { error: 'Failed to load read status' },
      { status: 500, headers: NO_STORE },
    );
  }
}
