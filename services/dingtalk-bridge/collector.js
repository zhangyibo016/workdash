#!/usr/bin/env node
/**
 * DingTalk live-ish message collector.
 *
 * The dws `event consume` / `+listen-im` event bus is fragile under systemd
 * (bus child startup failures, stale locks, and consumer RPC timeouts), so this
 * collector polls `dws chat message list-all` on a short interval instead.
 * Messages are upserted idempotently; old messages are never deleted.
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
    '[dingtalk-bridge] DATABASE_URL is required (no hardcoded fallback)',
  );
  process.exit(1);
}
const POLL_INTERVAL_MS = Math.max(
  5000,
  parseInt(process.env.POLL_INTERVAL_MS || '30000', 10),
);
const LOOKBACK_WINDOW_MS = Math.max(
  0,
  parseInt(process.env.LOOKBACK_WINDOW_MS || '60000', 10),
);
// Adaptive backoff. A poll shells out to `dws` and can take seconds even when
// the account is quiet, so hammering it every POLL_INTERVAL_MS 24/7 burns CPU
// and DingTalk API quota for nothing. While polls keep coming back empty we
// stretch the wait (30s → 60s → 120s …) up to POLL_IDLE_INTERVAL_MS; one
// message anywhere snaps it back to POLL_INTERVAL_MS and keeps it fast for
// POLL_ACTIVE_WINDOW_MS so an ongoing conversation still mirrors promptly.
const POLL_IDLE_INTERVAL_MS = Math.max(
  POLL_INTERVAL_MS,
  parseInt(process.env.POLL_IDLE_INTERVAL_MS || '120000', 10),
);
const POLL_ACTIVE_WINDOW_MS = Math.max(
  POLL_INTERVAL_MS,
  parseInt(process.env.POLL_ACTIVE_WINDOW_MS || '300000', 10),
);

const pool = new Pool({ connectionString: DATABASE_URL });

// 钉钉会给 AI 代发的消息打 messageAiSendFlag（例如 dws 自动回复/agent 代发时
// 值为 "DWS"）。这类消息不是他本人写的，入库存下来就会混进风格语料和归档，
// 所以在入库前直接丢弃，只计数。判定逻辑已收敛到 shared/aiSendFilter.js。

function runDws(args) {
  return dwsJson(args, { label: 'collector' });
}

async function pollOnce(startDate, endDate) {
  console.log(
    `[collector] Polling ${formatDwsDate(startDate)} → ${formatDwsDate(endDate)}`,
  );

  const result = runDws([
    'chat',
    'message',
    'list-all',
    '--start',
    formatDwsDate(startDate),
    '--end',
    formatDwsDate(endDate),
    '--page-all',
    '--page-limit',
    '100',
    '--max-items',
    '0',
    '--page-delay',
    '200',
  ]);

  if (!result || !result.result?.conversationMessagesList) {
    console.log('[collector] No messages returned');
    return 0;
  }

  const conversations = result.result.conversationMessagesList;
  // The common case on a quiet account: the API answers with an empty list.
  // Skip the pool checkout entirely instead of opening a client just to loop
  // over zero conversations.
  if (!conversations.some((conv) => (conv.messages || []).length > 0)) {
    console.log('[collector] Done. Total: 0 messages from 0 conversations');
    return 0;
  }

  let messageCount = 0;
  let aiSkipped = 0;

  const client = await pool.connect();
  try {
    for (const conv of conversations) {
      const messages = conv.messages || [];
      if (messages.length === 0) continue;

      const firstMsg = messages[0];
      const convType = firstMsg.conversationType || 'single';
      const convTitle = firstMsg.conversationTitle || null;
      const lastMessageAt = messages[messages.length - 1]?.createTime
        ? parseDwsTime(messages[messages.length - 1].createTime)
        : null;

      const conversationId = await upsertConversation(
        client,
        firstMsg.openConversationId,
        convType,
        convTitle,
        lastMessageAt,
      );

      for (const msg of messages) {
        const flag = aiSendFlag(msg);
        if (flag) {
          aiSkipped++;
          console.log(
            `[collector] 跳过 AI 代发（flag=${flag}）${msg.openMessageId || '?'} @ ${convTitle || ''}`,
          );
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
        `[collector] ✓ ${convTitle || firstMsg.openConversationId.substring(0, 20)}: ${messages.length} messages`,
      );
    }
  } finally {
    client.release();
  }

  console.log(
    `[collector] Done. Total: ${messageCount} messages from ${conversations.length} conversations` +
      (aiSkipped ? `（跳过 AI 代发 ${aiSkipped} 条）` : ''),
  );
  return messageCount;
}

async function main() {
  console.log(
    `[collector] DingTalk poll collector starting (interval: ${POLL_INTERVAL_MS}ms, idle: ${POLL_IDLE_INTERVAL_MS}ms)`,
  );

  // Start slightly in the past so the first poll catches recent messages even
  // if the service just started.
  let lastPollEnd = new Date(Date.now() - LOOKBACK_WINDOW_MS);
  let lastActivityAt = 0; // 0 = no message seen yet this process
  let emptyPolls = 0;
  let waitMs = POLL_INTERVAL_MS;

  while (true) {
    const now = new Date();
    const start = new Date(Math.max(lastPollEnd.getTime() - 5000, 0));
    let messageCount = 0;
    try {
      messageCount = await pollOnce(start, now);
    } catch (error) {
      console.error('[collector] Poll failed:', error.message || error);
    }
    // Advance the cursor even on a failed poll: retrying the same window
    // forever would never make progress and would pin the backoff to its floor.
    lastPollEnd = now;

    if (messageCount > 0) {
      lastActivityAt = Date.now();
      emptyPolls = 0;
    } else {
      emptyPolls += 1;
    }

    const active =
      lastActivityAt > 0 && Date.now() - lastActivityAt < POLL_ACTIVE_WINDOW_MS;
    // Gentle ramp: 30s → 60s → 120s → idle cap. Avoids snapping from realtime
    // straight to the slowest interval the moment one poll comes back empty.
    const nextWait = active
      ? POLL_INTERVAL_MS
      : Math.min(
          POLL_IDLE_INTERVAL_MS,
          POLL_INTERVAL_MS * 2 ** Math.min(emptyPolls, 8),
        );
    if (nextWait !== waitMs) {
      console.log(
        `[collector] 轮询间隔 ${nextWait / 1000}s` +
          (active ? '（活跃期）' : `（连续 ${emptyPolls} 次无新消息）`),
      );
      waitMs = nextWait;
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

process.on('SIGINT', async () => {
  console.log('[collector] Shutting down...');
  await pool.end();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('[collector] Shutting down...');
  await pool.end();
  process.exit(0);
});

main().catch((err) => {
  console.error('[collector] Fatal error:', err);
  process.exit(1);
});
