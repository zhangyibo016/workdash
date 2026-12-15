'use client';

import { useEffect, useRef, useState } from 'react';
import { ExternalLink, RotateCw } from 'lucide-react';

/**
 * The remote desktop (Selkies) that chatgpt.com runs in. The dashboard is
 * browsed via http://chatgpt.example.com and the site's gateway only
 * forwards that one hostname, so the desktop is reverse-proxied under the
 * same origin at /chatgpt-desktop/ (Caddy → container nginx → selkies, which
 * mounts every route under SELKIES_SUBFOLDER). Same-origin relative URL —
 * no cross-origin hoops, works from any machine that can reach workdash.
 *
 * Smoothness notes: the stream is H.264 over WebSockets, transcoded on the
 * server's CPU (no NVENC on this host). Framerate/CRF are capped in
 * docker-compose.yml (SELKIES_FRAMERATE / SELKIES_VIDEO_CRF). On the client we
 * keep the iframe mounted for the life of the page — remounting it tears down
 * the WebSocket and costs a full keyframe + reconnect.
 */
const DESKTOP_URL = '/chatgpt-desktop/';

export default function ChatGptClient() {
  const [nonce, setNonce] = useState(0);
  const [ready, setReady] = useState(false);
  const frameRef = useRef(null);

  useEffect(() => {
    setReady(false);
  }, [nonce]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--background)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-3 py-2">
        <span className="px-1 text-sm font-medium text-[var(--text-primary)]">ChatGPT</span>
        <span className="hidden text-xs text-[var(--text-tertiary)] sm:inline">
          真实浏览器远程桌面 · 登录一次长期有效
        </span>
        <button
          type="button"
          onClick={() => setNonce((n) => n + 1)}
          className="ml-auto inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
          title="重连画面"
        >
          <RotateCw size={14} />
          重连
        </button>
        <a
          href={DESKTOP_URL}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
          title="独立窗口打开"
        >
          <ExternalLink size={14} />
          独立窗口
        </a>
      </div>
      {!ready && (
        <div className="flex shrink-0 items-center justify-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-tertiary)]">
          正在连接远程桌面…首次启动约需十几秒
        </div>
      )}
      <iframe
        ref={frameRef}
        key={nonce}
        src={DESKTOP_URL}
        title="ChatGPT 桌面"
        className="block min-h-0 w-full flex-1 border-0 bg-black"
        allow="clipboard-read; clipboard-write; fullscreen"
        allowFullScreen
        onLoad={() => setReady(true)}
      />
    </div>
  );
}
