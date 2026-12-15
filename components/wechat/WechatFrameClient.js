'use client';

import { useEffect, useState } from 'react';
import { ArrowLeft, ExternalLink } from 'lucide-react';

const RETURN_TO_KEY = 'personaldash.wechat.returnTo';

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

// 与 OpenCode 主页相同的显示逻辑：顶部返回条 + 全屏 iframe。
// 微信远程桌面（Selkies，容器 workdash-wechat）默认经网关同源反代在
// /wechat-desktop/；也可用 NEXT_PUBLIC_WECHAT_URL 覆盖为独立地址。
function wechatOrigin() {
  const fromEnv = process.env.NEXT_PUBLIC_WECHAT_URL;
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return fromEnv.trim();
  }
  return '/wechat-desktop/';
}

export default function WechatFrameClient() {
  const [returnTo, setReturnTo] = useState(null);
  const [openUrl, setOpenUrl] = useState('');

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
    setOpenUrl(wechatOrigin());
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
        {openUrl && (
          <a
            href={openUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-9 items-center gap-2 rounded-md px-2 text-sm text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
          >
            <span>Open full page</span>
            <ExternalLink size={15} />
          </a>
        )}
      </div>
      {openUrl ? (
        <iframe
          src={openUrl}
          title="微信远程桌面"
          className="block min-h-0 w-full flex-1 border-0 bg-white"
          allow="clipboard-read; clipboard-write"
        />
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-[var(--text-secondary)]">
          微信远程桌面地址未配置。
        </div>
      )}
    </div>
  );
}
