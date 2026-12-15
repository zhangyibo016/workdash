import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const AUDIT_LOG = '/srv/log/gbrain-control-audit.log';
const GBRAIN_CLI = '/opt/bun-global/node_modules/gbrain/src/cli.ts';
const BUN = '/usr/local/bin/gbrain-bun';

function ensureLog() {
  try {
    const d = path.dirname(AUDIT_LOG);
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  } catch (e) {}
}

const ARG_MAP: Record<string, string[]> = {
  search: ['search'],
  import: ['import'],
  export: ['export'],
  sync: ['sync'],
};

export async function runGbrainAction(actionId: string, args: Record<string, any> = {}) {
  ensureLog();
  const env: any = { ...process.env };
  env.HOME = '/home/nextjs';
  env.BUN_INSTALL = '/home/nextjs/.bun';
  env.TMPDIR = '/tmp';
  env.XDG_CACHE_HOME = '/home/nextjs/.cache';
  env.XDG_CONFIG_HOME = '/home/nextjs/.config';
  env.GBRAIN_DATABASE_URL =
    process.env.GBRAIN_DATABASE_URL ||
    'postgresql://gbrain:CHANGE_ME@gbrain-db:5432/gbrain';
  env.GBRAIN_DB_URL = env.GBRAIN_DATABASE_URL;

  const argv: string[] = [GBRAIN_CLI, actionId];
  const q = args && args.query ? String(args.query).trim() : '';
  if (q && ARG_MAP[actionId]) argv.push(q);
  if (actionId === 'embed') argv.push('--stale', '--catch-up', '--yes');
  if (actionId === 'check-update' || actionId === 'status' || actionId === 'stats')
    argv.push('--json');

  return new Promise((resolve, reject) => {
    const p = spawn(BUN, argv, { env, shell: false, cwd: '/vault' });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    const long = ['embed', 'import', 'sync', 'dream'].includes(actionId);
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} }, long ? 1800000 : 120000);
    p.on('close', (code) => {
      clearTimeout(timer);
      try {
        fs.appendFileSync(AUDIT_LOG, `[${new Date().toISOString()}] ${argv[1]} ${JSON.stringify(args)} code=${code} out=${out.length}\n`);
      } catch (e) {}
      resolve({ code, stdout: out, stderr: err });
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      try {
        fs.appendFileSync(AUDIT_LOG, `[${new Date().toISOString()}] ${argv[1]} ERR ${e.message}\n`);
      } catch (e2) {}
      reject(e);
    });
  });
}
