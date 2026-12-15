import { ACTIONS } from '@/lib/control/gbrain-actions';

export const dynamic = 'force-dynamic';

export async function GET() {
  return Response.json({ actions: ACTIONS });
}
