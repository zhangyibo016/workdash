import { getSetting } from '@/lib/settings/resolve';
import MagpieFrameClient from '@/components/magpie/MagpieFrameClient';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Magpie 网关 - WorkDash' };

/**
 * Magpie's own web UI, embedded. Its page port also answers the gateway's
 * routes, so the iframe is the whole console.
 */
export default async function MagpiePage() {
  const [webUrl, webKey] = await Promise.all([
    getSetting('magpie.webUrl'),
    getSetting('magpie.webKey'),
  ]);

  const base = String(webUrl || '')
    .trim()
    .replace(/\/+$/, '');
  const key = String(webKey || '').trim();
  // The page key rides in the query string, exactly as magpie prints its own
  // link; the browser then keeps the sign-in cookie for ~400 days.
  const src = base ? `${base}/${key ? `?k=${encodeURIComponent(key)}` : ''}` : '';

  return <MagpieFrameClient src={src} webUrl={base} hasKey={Boolean(key)} />;
}
