/**
 * lib/mail/send.js — 通过企业邮箱 SMTP 发信（WorkDash 与 MCP 写操作共用）。
 *
 * 与 app/api/mail/send 的行为保持一致：不往镜像里插记录，发出后由 collector
 * 下一次轮询从「已发送」文件夹同步回来。
 */

import nodemailer from 'nodemailer';
import { mailConfig, readMailPassword } from './config';

const MAX_SUBJECT = 500;
const MAX_TEXT = 200000;

export function mailSendConfigured() {
  const cfg = mailConfig();
  return Boolean(cfg.account && readMailPassword());
}

/**
 * @param {{to: string[]|string, cc?: string[]|string, subject?: string, text?: string}} input
 */
export async function sendMail({ to, cc, subject, text } = {}) {
  const cfg = mailConfig();
  const password = readMailPassword();
  if (!cfg.account || !password) {
    const error = new Error(
      'mail not configured (MAIL_ACCOUNT / MAIL_PASSWORD_FILE)',
    );
    error.code = 'not_configured';
    throw error;
  }

  const toList = Array.isArray(to)
    ? to.filter(Boolean)
    : to
      ? [to]
      : [];
  const ccList = Array.isArray(cc)
    ? cc.filter(Boolean)
    : cc
      ? [cc]
      : [];
  const cleanSubject = String(subject || '').slice(0, MAX_SUBJECT);
  const cleanText = String(text || '').slice(0, MAX_TEXT);

  if (!toList.length) {
    const error = new Error('to is required');
    error.code = 'bad_args';
    throw error;
  }
  if (!cleanSubject && !cleanText) {
    const error = new Error('subject or text required');
    error.code = 'bad_args';
    throw error;
  }

  const transporter = nodemailer.createTransport({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpPort === 465,
    auth: { user: cfg.account, pass: password },
  });

  const info = await transporter.sendMail({
    from: `"Yungu (WorkDash)" <${cfg.account}>`,
    to: toList.join(', '),
    cc: ccList.length ? ccList.join(', ') : undefined,
    subject: cleanSubject,
    text: cleanText,
  });

  return {
    sent: true,
    messageId: info.messageId || null,
    from: cfg.account,
    to: toList,
    cc: ccList,
  };
}
