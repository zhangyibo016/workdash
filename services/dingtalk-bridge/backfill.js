#!/usr/bin/env node
/**
 * DingTalk history backfill — pulls recent messages via dws chat message list-all
 * and upserts into the database using raw SQL (since Prisma client is out of sync).
 */

import { createRequire } from 'module';
import { parseDwsTime, formatDwsDate } from './dwsTime.js';
import { dwsJson } from './shared/dwsClient.js';
import { aiSendFlag } from './shared/aiSendFilter.js';
import { upsertConversation, upsertMessage } from './shared/upsert.js';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error(
    '[dingtalk-backfill] DATABASE_URL is required (no hardcoded fallback)',
  );
  process.exit(1);
}
const DAYS_BACK = parseInt(process.env.DAYS_BACK || '90');

const pool = new Pool({ connectionString: DATABASE_URL });

// AI 代发剔除、dws 调用与 upsert 行为统一走 shared/，与 collector.js 共用
// 同一份实现，避免 collector 与 backfill 的 upsert 语义再度分叉。

function runDws(args) {
  return dwsJson(args, { label: 'backfill', timeout: 600000, maxBuffer: 50 * 1024 * 1024 });
}

async function main() {
  console.log(`[backfill] Pulling messages from last ${DAYS_BACK} days...`);

  const endDate = new Date();
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - DAYS_BACK);

  const startIso = formatDwsDate(startDate);
  const endIso = formatDwsDate(endDate);

  console.log(`[backfill] Range: ${startIso} to ${endIso}`);

  const result = runDws([
    'chat',
    'message',
    'list-all',
    '--start',
    startIso,
    '--end',
    endIso,
    '--page-all',
    '--page-limit',
    '100',
    '--max-items',
    '0',
    '--page-delay',
    '200',
  ]);

  if (!result || !result.result?.conversationMessagesList) {
    console.error('[backfill] No messages returned');
    await pool.end();
    return;
  }

  const conversations = result.result.conversationMessagesList;
  console.log(
    `[backfill] Found ${conversations.length} conversations with messages`,
  );

  const client = await pool.connect();
  let messageCount = 0;
  let aiSkipped = 0;

  try {
    for (const conv of conversations) {
      const messages = conv.messages || [];
      if (messages.length === 0) continue;

      const firstMsg = messages[0];
      const convType = firstMsg.conversationType || 'single';
      const convTitle = firstMsg.conversationTitle || null;

      const conversationId = await upsertConversation(
        client,
        firstMsg.openConversationId,
        convType,
        convTitle,
      );

      for (const msg of messages) {
        const flag = aiSendFlag(msg);
        if (flag) {
          aiSkipped++;
          continue;
        }
        const normalized = {
          openMessageId: msg.openMessageId,
          senderId: msg.senderId || msg.senderStaffId || 'unknown',
          senderName: msg.senderName || msg.sender || 'Unknown',
          senderOpenDingTalkId: msg.senderOpenDingTalkId || null,
          content: msg.content || msg.text || '',
          messageType: msg.messageType || 'text',
          createdAt: parseDwsTime(msg.createTime),
        };
        await upsertMessage(client, normalized, conversationId);
        messageCount++;
      }

      console.log(
        `[backfill] ✓ ${convTitle || firstMsg.openConversationId.substring(0, 20)}: ${messages.length} messages`,
      );
    }
  } finally {
    client.release();
  }

  console.log(
    `[backfill] Done. Total: ${messageCount} messages from ${conversations.length} conversations` +
      (aiSkipped ? `（跳过 AI 代发 ${aiSkipped} 条）` : ''),
  );
  await pool.end();
}

main().catch(async (err) => {
  console.error('[backfill] Fatal error:', err);
  await pool.end();
  process.exit(1);
});
