import fs from 'fs';

const AUDIT_LOG = '/srv/log/gbrain-control-audit.log';

export async function GET() {
  try {
    if (!fs.existsSync(AUDIT_LOG)) {
      return Response.json({ audit: [] });
    }
    const data = fs.readFileSync(AUDIT_LOG, 'utf8');
    const lines = data.trim().split('\n').reverse().slice(0, 200);
    return Response.json({ audit: lines });
  } catch (e) {
    return Response.json({ audit: [] });
  }
}
