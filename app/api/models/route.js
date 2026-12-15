import { NextResponse } from 'next/server';
import { load, applyLocal, clientView, targets } from '@/lib/models/registry';

export const dynamic = 'force-dynamic';

export async function GET() {
  const reg = load();
  return NextResponse.json(
    {
      ok: true,
      version: reg.version,
      active: reg.active,
      variables: reg.variables,
      targets: targets(),
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid JSON' }, { status: 400 });
  }
  const variables = body?.variables;
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) {
    return NextResponse.json(
      { ok: false, error: 'variables 必须是对象' },
      { status: 400 },
    );
  }
  for (const [id, v] of Object.entries(variables)) {
    if (!String(v?.model || '').trim()) {
      return NextResponse.json(
        { ok: false, error: `变量「${id}」缺少模型名` },
        { status: 400 },
      );
    }
  }

  const result = applyLocal({ variables, active: body?.active });
  const reg = load();
  return NextResponse.json({
    ok: true,
    version: reg.version,
    active: reg.active,
    variables: reg.variables,
    targets: targets(),
    notes: result.notes,
    applied: result.applied,
  });
}
