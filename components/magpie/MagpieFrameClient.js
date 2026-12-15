'use client';

import { useEffect, useState } from 'react';
import { ArrowLeft, Bird, ExternalLink } from 'lucide-react';

const RETURN_TO_KEY = 'personaldash.magpie.returnTo';

function safeInternalPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
    return null;
  }
  return value;
}

/**
 * Magpie's own web UI, inside the WorkDash shell so the sidebar stays usable.
 * Its page port answers the gateway's routes too, so one iframe is the whole
 * console: providers, routing groups, usage, gateway keys and settings.
 */
export default function MagpieFrameClient({ src, webUrl, hasKey }) {
  const [returnTo, setReturnTo] = useState(null);

  useEffect(() => {
    let target = null;
    try {
      target = safeInternalPath(sessionStorage.getItem(RETURN_TO_KEY));
      sessionStorage.removeItem(RETURN_TO_KEY);
    } catch {
      // Fall through to a same-origin referrer or the WorkDash landing page.
    }

    if (!target && document.referrer) {
      try {
        const referrer = new URL(document.referrer);
        if (referrer.origin === window.location.origin) {
          target = `${referrer.pathname}${referrer.search}${referrer.hash}`;
        }
      } catch {
        // Invalid referrers are ignored.
      }
    }
    setReturnTo(target || '/');
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--background)]">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-3 sm:px-4">
        <button
          type="button"
          onClick={() => window.location.assign(returnTo || '/')}
          className="inline-flex min-h-9 items-center gap-2 rounded-md px-2 text-sm font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
          aria-label="Back to WorkDash"
        >
          <ArrowLeft size={16} />
          <span>Back</span>
        </button>
        <Bird size={16} className="shrink-0 text-[var(--accent)]" />
        <h1 className="flex-1 truncate text-sm font-semibold text-[var(--text-primary)]">
          Magpie 网关
        </h1>
        {!hasKey ? (
          <span className="hidden text-xs text-[var(--text-tertiary)] lg:inline">
            首次打开需要页面密钥（Settings → Magpie 填写，或直接在界面里粘贴）
          </span>
        ) : null}
        {webUrl ? (
          <a
            href={webUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-9 shrink-0 items-center gap-2 rounded-md px-2 text-sm text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
          >
            <span className="hidden sm:inline">Open full page</span>
            <ExternalLink size={15} />
          </a>
        ) : null}
      </div>
      {src ? (
        <iframe
          src={src}
          title="Magpie"
          className="block min-h-0 w-full flex-1 border-0 bg-white"
          allow="clipboard-read; clipboard-write"
        />
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-[var(--text-tertiary)]">
          还没有配置 Magpie Web UI 地址。到 Settings → Magpie 填上；宿主机上{' '}
          <code className="mx-1">magpie daemon web on --lan</code>
          后会监听 0.0.0.0:3430。
        </div>
      )}
    </div>
  );
}
