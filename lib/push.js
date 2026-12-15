/**
 * lib/push.js — Web Push 的唯一出口。
 *
 * 所有发送方（taskReminder / promiseKeeper / gitlab/sync / api/push/send）
 * 都应走 sendToAllSubscriptions()，由这里统一处理：
 *   - 读取订阅
 *   - 发送并统计成功/失败
 *   - 清理 404/410 的失效 endpoint
 *   - 未配置时只打一次 warn，避免静默丢通知
 *
 * 客户端订阅所需的 public key 通过 GET /api/push/status 运行时下发，
 * 不再依赖 NEXT_PUBLIC_VAPID_PUBLIC_KEY（构建期内联，换钥必须重建镜像）。
 */

import webPush from 'web-push';
import prisma from './db.js';

const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
const vapidSubject =
  process.env.VAPID_SUBJECT || 'mailto:admin@example.com';

if (vapidPublicKey && vapidPrivateKey) {
  webPush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
}

/** 只提醒一次，避免每小时刷屏。 */
let warnedNotConfigured = false;

export function isPushConfigured() {
  return Boolean(vapidPublicKey && vapidPrivateKey);
}

export function getVapidPublicKey() {
  return vapidPublicKey || null;
}

/** 给 /api/push/status 用：不含私钥，只回公钥与订阅数。 */
export async function getPushStatus() {
  let subscriptions = 0;
  try {
    subscriptions = await prisma.pushSubscription.count();
  } catch (error) {
    console.error('[push] 读取订阅数失败:', error.message || error);
  }
  return {
    configured: isPushConfigured(),
    publicKey: getVapidPublicKey(),
    subscriptions,
    // 浏览器 Web Push 只在安全上下文（HTTPS 或 localhost）可用。
    secureContextRequired: true,
  };
}

export async function sendPushNotification(subscription, payload) {
  if (!isPushConfigured()) {
    if (!warnedNotConfigured) {
      warnedNotConfigured = true;
      console.warn(
        '[push] VAPID 未配置，通知已跳过。生成密钥：npx web-push generate-vapid-keys（写入 VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY 后重启 app）',
      );
    }
    return null;
  }
  return webPush.sendNotification(subscription, JSON.stringify(payload));
}

/**
 * 向所有订阅终端发送同一条通知。
 * @returns {Promise<{sent:number,total:number,failed:number,pruned:number,skipped?:string}>}
 */
export async function sendToAllSubscriptions(payload) {
  if (!isPushConfigured()) {
    if (!warnedNotConfigured) {
      warnedNotConfigured = true;
      console.warn(
        '[push] VAPID 未配置，通知已跳过。生成密钥：npx web-push generate-vapid-keys（写入 VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY 后重启 app）',
      );
    }
    return { sent: 0, total: 0, failed: 0, pruned: 0, skipped: 'not-configured' };
  }

  const subscriptions = await prisma.pushSubscription.findMany();
  if (subscriptions.length === 0) {
    return { sent: 0, total: 0, failed: 0, pruned: 0, skipped: 'no-subscriptions' };
  }

  const results = await Promise.allSettled(
    subscriptions.map((sub) =>
      sendPushNotification(
        { endpoint: sub.endpoint, keys: sub.keys },
        payload,
      ),
    ),
  );

  const deadEndpoints = [];
  let failed = 0;

  results.forEach((result, index) => {
    if (result.status !== 'rejected') return;
    failed += 1;
    const status = result.reason?.statusCode;
    if (status === 404 || status === 410) {
      deadEndpoints.push(subscriptions[index].endpoint);
    } else {
      console.warn(
        '[push] 发送失败:',
        status || '',
        result.reason?.message || result.reason,
        result.reason?.body ? `body=${result.reason.body}` : '',
      );
    }
  });

  if (deadEndpoints.length > 0) {
    await prisma.pushSubscription
      .deleteMany({ where: { endpoint: { in: deadEndpoints } } })
      .catch((error) =>
        console.error('[push] 清理失效订阅失败:', error.message || error),
      );
  }

  return {
    sent: subscriptions.length - failed,
    total: subscriptions.length,
    failed,
    pruned: deadEndpoints.length,
  };
}

export { webPush };