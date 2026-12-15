'use client';

/**
 * components/browser/EgressToggle.js — one-button egress switch in the toolbar.
 *
 * Layering: this component owns nothing about proxying — it only calls the
 * existing /api/browser/egress endpoints via lib/browser/egressClient, and the
 * server-side egress policy (urlPolicy/egressStore) stays untouched. The shim
 * behind EGRESS_PROXY_URL decides whether "on" exits via the ssh tunnel (VPS)
 * or directly; see ~/workdash-egress on the host.
 */

import { useCallback, useEffect, useState } from 'react';
import { Shield, ShieldOff } from 'lucide-react';
import { readEgressStatus, pushEgress } from '@/lib/browser/egressClient';

/** Proxy URL override; defaults to a local host-side http2socks shim. */
const EGRESS_PROXY_URL =
  process.env.NEXT_PUBLIC_EGRESS_PROXY_URL || 'http://127.0.0.1:3128';

export default function EgressToggle({ session, className }) {
  const [on, setOn] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let alive = true;
    readEgressStatus(session)
      .then((res) => {
        if (alive) setOn(Boolean(res?.ok && res.proxy));
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setReady(true);
      });
    return () => {
      alive = false;
    };
  }, [session]);

  const toggle = useCallback(async () => {
    const next = !on;
    setOn(next); // optimistic; rollback if the server disagrees
    const res = await pushEgress(session, next ? EGRESS_PROXY_URL : '').catch(() => null);
    if (!res?.ok) setOn(!next);
  }, [on, session]);

  return (
    <button
      type="button"
      onClick={toggle}
      className={`${className ?? ''} ${on ? 'text-[var(--accent)]' : ''} ${ready ? '' : 'opacity-40'}`}
      aria-pressed={on}
      aria-label={on ? 'Egress proxy on' : 'Egress proxy off'}
      title={on ? '出网：走 VPS 代理（点击切直连）' : '出网：直连（点击切走 VPS 代理）'}
    >
      {on ? <Shield size={15} /> : <ShieldOff size={15} />}
    </button>
  );
}
