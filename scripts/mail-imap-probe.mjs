// One-off IMAP handshake probe for the Yungu mailbox. Run from repo root:
//   MAIL_ACCOUNT=... MAIL_PASSWORD_FILE=... node scripts/mail-imap-probe.mjs
import fs from 'node:fs';
import { ImapFlow } from 'imapflow';

const account = process.env.MAIL_ACCOUNT;
const password = (process.env.MAIL_PASSWORD_FILE
  ? fs.readFileSync(process.env.MAIL_PASSWORD_FILE, 'utf8')
  : process.env.MAIL_PASSWORD
).trim();

const client = new ImapFlow({
  host: process.env.MAIL_IMAP_HOST || 'imap.qiye.aliyun.com',
  port: Number(process.env.MAIL_IMAP_PORT || 993),
  secure: true,
  auth: { user: account, pass: password },
  logger: { debug: false, info: () => {}, warn: (o) => console.warn(o), error: (o) => console.error(o) },
  clientInfo: { name: 'WorkDash', version: '1.0', vendor: 'workdash' },
});

await client.connect();
console.log('LOGIN OK');
console.log('capabilities:', [...client.capabilities].join(' '));
const folders = await client.list();
for (const f of folders) {
  const flagList = f.flags instanceof Set ? [...f.flags] : f.flags || [];
  console.log(`folder: ${f.path} | flags=${flagList.join(',')} | special=${f.specialUse?.flag || ''}(${f.specialUse?.source || ''})`);
}
const inbox = folders.find((f) => f.path.toUpperCase() === 'INBOX');
if (inbox) {
  const lock = await client.getMailboxLock(inbox.path);
  console.log('INBOX exists:', lock.exists, 'uidValidity:', lock.uidValidity, 'uidNext:', lock.uidNext);
  let shown = 0;
  for await (const m of client.fetch({ uid: '1:*' }, { uid: true, envelope: true, flags: true }, { uid: true })) {
    if (shown++ >= 5) break;
    console.log(`uid=${m.uid} date=${m.envelope?.date} from=${m.envelope?.from?.[0]?.address} subj=${(m.envelope?.subject || '').slice(0, 60)}`);
  }
  lock.release();
}
await client.logout().catch(() => {});
await client.close().catch(() => {});
