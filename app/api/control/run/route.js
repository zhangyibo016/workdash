export async function POST(req) {
  try {
    const body = await req.json();
    const { actionId, args = {} } = body || {};
    const { runGbrainAction } = await import('@/lib/control/exec');
    const res = await runGbrainAction(actionId, args);
    return Response.json(res);
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
