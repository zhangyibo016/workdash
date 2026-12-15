/**
 * app/api/relay/route.js — 校园中继开关（控制台）
 *
 * 前端卡片 → 本路由 → 宿主 ~/proxy/agent.js（默认 127.0.0.1:3130，token 鉴权）。
 * 容器里没有权限停宿主进程，也不该有；这里只做转发，真正的启停由宿主
 * switch.sh 完成（它负责本地进程、VPS relayd 和日志清理）。
 *
 *   GET  /api/relay             → {state, procs, listening, vps}
 *   POST /api/relay?state=on|off
 *
 * Token 从 RELAY_TOKEN_FILE（默认 /run/relay-token，compose 里只读挂载宿主文件）
 * 读取，不落在镜像里也不进环境变量。
 */
import fs from 'node:fs';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const AGENT = process.env.RELAY_AGENT_URL || 'http://127.0.0.1:3130';

function token() {
  try {
    return fs.readFileSync(process.env.RELAY_TOKEN_FILE || '/run/relay-token', 'utf8').trim();
  } catch {
    return '';
  }
}

async function call(pathname, init = {}) {
  return fetch(AGENT + pathname, {
    ...init,
    headers: { ...(init.headers || {}), 'x-relay-token': token() },
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
  });
}

function reply(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

export async function GET() {
  try {
    const r = await call('/status');
    return reply(await r.json(), r.status);
  } catch {
    return reply({ ok: false, error: 'agent_unreachable', message: '宿主开关服务不可达' }, 503);
  }
}

export async function POST(request) {
  const state = new URL(request.url).searchParams.get('state');
  if (!['on', 'off'].includes(state)) return reply({ ok: false, error: 'bad_state' }, 400);
  try {
    const r = await call(`/switch?state=${state}`, { method: 'POST' });
    return reply(await r.json(), r.status);
  } catch {
    return reply({ ok: false, error: 'agent_unreachable', message: '宿主开关服务不可达' }, 503);
  }
}