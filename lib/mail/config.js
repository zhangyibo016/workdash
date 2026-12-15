/**
 * lib/mail/config.js — environment-driven settings for the Yungu mailbox.
 *
 * Same conventions as lib/dingtalk: raw values come from .env (loaded by
 * compose for both the app and the mail-bridge container). The password is
 * read from a file (MAIL_PASSWORD_FILE, bind-mounted :ro) and falls back to
 * MAIL_PASSWORD for hosts that prefer plain env.
 */

import fs from 'node:fs';

function trim(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function readMailPassword() {
  const file = trim(process.env.MAIL_PASSWORD_FILE);
  if (file) {
    try {
      return trim(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      console.error(`[mail] MAIL_PASSWORD_FILE unreadable (${file}): ${error.message}`);
      return '';
    }
  }
  return trim(process.env.MAIL_PASSWORD);
}

export function mailConfig() {
  const account = trim(process.env.MAIL_ACCOUNT);
  return {
    account,
    imapHost: trim(process.env.MAIL_IMAP_HOST) || 'imap.qiye.aliyun.com',
    imapPort: Number.parseInt(process.env.MAIL_IMAP_PORT || '993', 10),
    smtpHost: trim(process.env.MAIL_SMTP_HOST) || 'smtp.qiye.aliyun.com',
    smtpPort: Number.parseInt(process.env.MAIL_SMTP_PORT || '465', 10),
    // CSV override for the synced folders; empty = auto-detect INBOX + \Sent.
    folders: trim(process.env.MAIL_FOLDERS)
      ? trim(process.env.MAIL_FOLDERS)
          .split(',')
          .map((f) => f.trim())
          .filter(Boolean)
      : null,
  };
}

export function mailConfigured() {
  const cfg = mailConfig();
  return Boolean(cfg.account && readMailPassword());
}
