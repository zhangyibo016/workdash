import { NextResponse } from 'next/server';
import nodemailer from 'nodemailer';
import { mailConfig, readMailPassword } from '@/lib/mail/config';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/mail/send  { to: [addr], cc?: [addr], subject, text }
 * Sends through Alimail SMTP. No mirror insert: the copy Alimail keeps in
 * 已发送 is picked up by the collector on its next poll.
 */
export async function POST(request) {
  try {
    const cfg = mailConfig();
    const password = readMailPassword();
    if (!cfg.account || !password) {
      return NextResponse.json({ error: 'mail not configured (MAIL_ACCOUNT / MAIL_PASSWORD_FILE)' }, { status: 503 });
    }
    const body = await request.json();
    const to = Array.isArray(body.to) ? body.to.filter(Boolean) : body.to ? [body.to] : [];
    const cc = Array.isArray(body.cc) ? body.cc.filter(Boolean) : body.cc ? [body.cc] : [];
    const subject = String(body.subject || '').slice(0, 500);
    const text = String(body.text || '').slice(0, 200000);
    if (!to.length) return NextResponse.json({ error: 'to is required' }, { status: 400 });
    if (!subject && !text) return NextResponse.json({ error: 'subject or text required' }, { status: 400 });

    const transporter = nodemailer.createTransport({
      host: cfg.smtpHost,
      port: cfg.smtpPort,
      secure: cfg.smtpPort === 465,
      auth: { user: cfg.account, pass: password },
    });

    const info = await transporter.sendMail({
      from: `"Yungu (WorkDash)" <${cfg.account}>`,
      to: to.join(', '),
      cc: cc.length ? cc.join(', ') : undefined,
      subject,
      text,
    });

    return NextResponse.json({ sent: true, messageId: info.messageId || null });
  } catch (error) {
    console.error('[api/mail/send]', error);
    return NextResponse.json({ error: error.message }, { status: 502 });
  }
}
