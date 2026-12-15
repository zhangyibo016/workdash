'use client';

import { useEffect, useState } from 'react';
import { ArrowLeft, ExternalLink, RotateCw } from 'lucide-react';

const RETURN_TO_KEY = 'personaldash.desktop.returnTo';

function safeInternalPath(value) {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//')
  ) {
    return null;
  }
  return value;
}

// 沙盒桌面（真 VNC / noVNC）默认经网关同源反代在 /wechat-desktop/。
// 页面本身是独立 Next.js 路由，便于侧边栏进入；也可用
// NEXT_PUBLIC_DESKTOP_URL 覆盖为独立地址。
function desktopOrigin() {
  const fromEnv = process.env.NEXT_PUBLIC_DESKTOP_URL;
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return fromEnv.trim();
  }
  return '/wechat-desktop/';
}

export default function SandboxDesktopClient() {
  const [returnTo, setReturnTo] = useState(null);
  const [openUrl, setOpenUrl] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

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
    setOpenUrl(desktopOrigin());
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--background)]">
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-3 sm:px-4">
        <button
          type="button"
          onClick={() => window.location.assign(returnTo || '/')}
          className="inline-flex min-h-9 items-center gap-2 rounded-md px-2 text-sm font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
          aria-label="Back to WorkDash"
        >
          <ArrowLeft size={16} />
          <span>Back</span>
        </button>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setReloadKey((key) => key + 1)}
            className="inline-flex min-h-9 items-center gap-2 rounded-md px-2 text-sm text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
            aria-label="重新连接桌面"
          >
            <RotateCw size={15} />
            <span className="hidden sm:inline">重新连接</span>
          </button>
          {openUrl && (
            <a
              href={openUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-9 items-center gap-2 rounded-md px-2 text-sm text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
            >
              <span className="hidden sm:inline">Open full page</span>
              <ExternalLink size={15} />
            </a>
          )}
        </div>
      </div>
      {openUrl ? (
        <iframe
          key={reloadKey}
          src={openUrl}
          title="沙盒桌面"
          className="block min-h-0 w-full flex-1 border-0 bg-black"
          allow="clipboard-read; clipboard-write"
        />
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-[var(--text-secondary)]">
          沙盒桌面地址未配置。
        </div>
      )}
    </div>
  );
}