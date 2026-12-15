import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { Client } from 'pg';
import { DEFAULTS, searchDefaults } from '@/lib/control/settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CFG = '/home/nextjs/.gbrain/config.json';
const GBRAIN_CLI = '/opt/bun-global/node_modules/gbrain/src/cli.ts';
const BUN = '/usr/local/bin/gbrain-bun';
const DB_URL =
  process.env.GBRAIN_DATABASE_URL ||
  'postgresql://gbrain:CHANGE_ME@gbrain-db:5432/gbrain';
const AUDIT = '/srv/log/gbrain-control-audit.log';

const SECRET_RE = /(api_key|api_token|access_token|secret|password)$/i;

function flatten(obj, prefix, out) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? prefix + '.' + k : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = Array.isArray(v) ? JSON.stringify(v) : v;
  }
  return out;
}

function redact(key, val) {
  if (val === undefined || val === null) return '';
  if (SECRET_RE.test(key)) return val === '' ? '' : '••••••';
  if (typeof val === 'string' && /^postgres(ql)?:\/\//.test(val))
    return val.replace(/:\/\/([^:]+):[^@]+@/, '://$1:••••@');
  return val;
}

export async function GET() {
  const values = {};

  try {
    const raw = JSON.parse(fs.readFileSync(CFG, 'utf8'));
    const flat = flatten(raw, '', {});
    for (const [k, v] of Object.entries(flat)) values[k] = redact(k, v);
    if (raw.engine) values.engine = raw.engine;
    if (raw.database_url) values.database_url = redact('database_url', raw.database_url);
  } catch (e) {
    values.__file_error = String(e.message || e);
  }

  try {
    const c = new Client({ connectionString: DB_URL, connectionTimeoutMillis: 5000 });
    await c.connect();
    const r = await c.query('select key, value from config');
    for (const row of r.rows) {
      const v = row.value;
      values[row.key] =
        v === null || v === undefined
          ? ''
          : typeof v === 'string'
            ? v
            : JSON.stringify(v);
    }
    await c.end();
  } catch (e) {
    values.__db_error = String(e.message || e);
  }

  try {
    const pkg = JSON.parse(
      fs.readFileSync('/opt/bun-global/node_modules/gbrain/package.json', 'utf8'),
    );
    values.version = pkg.version;
  } catch (e) {}

  const mode = String(values['search.mode'] || 'balanced');
  const defaults = { ...DEFAULTS, ...searchDefaults(mode) };

  return Response.json({ values, defaults });
}

function runBun(args) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      HOME: '/home/nextjs',
      BUN_INSTALL: '/home/nextjs/.bun',
      TMPDIR: '/tmp',
      XDG_CACHE_HOME: '/home/nextjs/.cache',
      XDG_CONFIG_HOME: '/home/nextjs/.config',
      GBRAIN_DATABASE_URL: DB_URL,
      GBRAIN_DB_URL: DB_URL,
    };
    const p = spawn(BUN, [GBRAIN_CLI, ...args], { env, shell: false, cwd: '/vault' });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (err += d.toString()));
    const timer = setTimeout(() => {
      try {
        p.kill('SIGKILL');
      } catch (e) {}
    }, 60000);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: '', stderr: String(e.message || e) });
    });
  });
}

export async function POST(req) {
  try {
    const body = await req.json().catch(() => ({}));
    const key = String(body.key || '').trim();
    const op = body.op === 'unset' ? 'unset' : 'set';
    const value = body.value;

    if (!key || !/^[A-Za-z0-9_.:-]+$/.test(key))
      return Response.json({ error: '设置项名称不合法' }, { status: 400 });
    if (key === 'engine')
      return Response.json(
        { error: '存储引擎不能在这里改，需要用数据迁移功能' },
        { status: 400 },
      );

    const clearing = op === 'unset' || value === null || value === undefined || value === '';
    const args = clearing
      ? ['config', 'unset', key]
      : ['config', 'set', key, String(value)];

    let res = await runBun(args);
    if (res.code !== 0 && /--force/i.test((res.stderr || '') + (res.stdout || ''))) {
      res = await runBun([...args, '--force']);
    }

    try {
      fs.appendFileSync(
        AUDIT,
        '[' +
          new Date().toISOString() +
          '] config ' +
          (clearing ? 'unset' : 'set') +
          ' ' +
          key +
          ' code=' +
          res.code +
          '\n',
      );
    } catch (e) {}

    return Response.json(res);
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
}
