'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import useSWR from 'swr';
import {
  Bell,
  CheckCheck,
  ChevronLeft,
  ExternalLink,
  Inbox,
  X,
} from 'lucide-react';
import { fetchJson } from '@/lib/fetcher';
import { cn } from '@/lib/utils';
import { messageTypeLabel, messageLink } from '@/lib/yungu/messages';

const KEY = '/api/yungu/messages';
const OPEN_MS = 460;
const CLOSE_MS = 240;

function formatTime(value) {
  if (!value) return '';
  const date = new Date(String(value).replace(' ', 'T'));
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * 顶栏铃铛 + 云谷课堂站内信卡片。
 *
 * 点击铃铛时卡片从铃铛位置「飞」到屏幕中央（FLIP + 带回弹的缓动），
 * 点击遮罩 / 关闭按钮再飞回去。列表点开看全文并顺带标记已读（平台没有
 * 归档，已读即从列表移除，所以详情要先用本地快照渲染）。
 */
export default function MessageBell({ className }) {
  const { data, mutate } = useSWR(KEY, fetchJson, {
    refreshInterval: 60_000,
    revalidateOnFocus: true,
  });
  const entries = useMemo(
    () => (Array.isArray(data?.entries) ? data.entries : []),
    [data],
  );
  const count = entries.length;

  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState(null);
  const [pending, setPending] = useState(null);
  const [error, setError] = useState('');

  const buttonRef = useRef(null);
  const cardRef = useRef(null);
  const overlayRef = useRef(null);
  const originRef = useRef(null);

  const animateIn = useCallback(() => {
    const card = cardRef.current;
    const origin = originRef.current;
    if (!card || !origin) return;
    const rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dx = origin.left + origin.width / 2 - (rect.left + rect.width / 2);
    const dy = origin.top + origin.height / 2 - (rect.top + rect.height / 2);
    const sx = origin.width / rect.width;
    const sy = origin.height / rect.height;
    card.animate(
      [
        {
          transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`,
          opacity: 0.3,
          borderRadius: '999px',
        },
        {
          transform: 'translate(0, 0) scale(1, 1)',
          opacity: 1,
          borderRadius: '18px',
        },
      ],
      {
        duration: OPEN_MS,
        easing: 'cubic-bezier(0.22, 1.36, 0.36, 1)',
        fill: 'both',
      },
    );
    overlayRef.current?.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 220,
      fill: 'both',
    });
  }, []);

  const close = useCallback(() => {
    const card = cardRef.current;
    const origin = originRef.current;
    if (!card || !origin) {
      setOpen(false);
      return;
    }
    const rect = card.getBoundingClientRect();
    const dx = origin.left + origin.width / 2 - (rect.left + rect.width / 2);
    const dy = origin.top + origin.height / 2 - (rect.top + rect.height / 2);
    const sx = origin.width / rect.width;
    const sy = origin.height / rect.height;
    const animation = card.animate(
      [
        {
          transform: 'translate(0, 0) scale(1, 1)',
          opacity: 1,
          borderRadius: '18px',
        },
        {
          transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`,
          opacity: 0,
          borderRadius: '999px',
        },
      ],
      {
        duration: CLOSE_MS,
        easing: 'cubic-bezier(0.4, 0, 1, 1)',
        fill: 'both',
      },
    );
    animation.onfinish = () => {
      setOpen(false);
      setDetail(null);
      setError('');
    };
    overlayRef.current?.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: CLOSE_MS,
      fill: 'both',
    });
  }, []);

  const openPanel = useCallback(() => {
    if (!buttonRef.current) return;
    originRef.current = buttonRef.current.getBoundingClientRect();
    setOpen(true);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const frame = requestAnimationFrame(animateIn);
    const onKey = (event) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, close, animateIn]);

  const mark = useCallback(
    async (payload) => {
      try {
        const result = await fetchJson(KEY, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        await mutate(result, { revalidate: false });
        setError('');
        return true;
      } catch (markError) {
        setError(markError.message || '标记已读失败');
        return false;
      }
    },
    [mutate],
  );

  const openMessage = useCallback(
    async (message) => {
      setDetail(message);
      setPending(message.messageId);
      await mark({ ids: [message.messageId] });
      setPending(null);
    },
    [mark],
  );

  const markAll = useCallback(async () => {
    if (!entries.length) return;
    setPending('all');
    const ok = await mark({ all: true });
    if (ok) setDetail(null);
    setPending(null);
  }, [entries.length, mark]);

  const link = detail ? messageLink(detail) : null;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={openPanel}
        title={count > 0 ? `${count} 条未读消息` : '云谷课堂消息'}
        aria-label={count > 0 ? `${count} 条未读消息` : '云谷课堂消息'}
        className={cn(
          'relative inline-flex h-9 w-9 items-center justify-center rounded-lg',
          'text-[var(--text-secondary)] transition-colors',
          'hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]',
          className,
        )}
      >
        <Bell size={18} />
        {count > 0 && (
          <span
            className={cn(
              'absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center',
              'rounded-full bg-[var(--error)] px-1 text-[0.625rem] font-bold leading-none',
              'text-[var(--on-error)]',
            )}
          >
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>

      {open && typeof document !== 'undefined'
        ? createPortal(
            <div className="fixed inset-0 z-[70]">
              <div
                ref={overlayRef}
                onClick={close}
                className="absolute inset-0 bg-black/35 backdrop-blur-[2px]"
              />
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
                <div
                  ref={cardRef}
                  role="dialog"
                  aria-modal="true"
                  aria-label="云谷课堂消息"
                  onClick={(event) => event.stopPropagation()}
                  className={cn(
                    'pointer-events-auto flex h-[min(72vh,640px)] w-[min(92vw,560px)]',
                    'flex-col overflow-hidden',
                    'rounded-[18px] border border-[color:color-mix(in_srgb,var(--outline)_18%,transparent)]',
                    'bg-[var(--surface-card)] shadow-2xl',
                  )}
                >
                <div className="flex items-center justify-between gap-3 border-b border-[color:color-mix(in_srgb,var(--outline)_14%,transparent)] px-5 py-4">
                  <div className="flex min-w-0 items-center gap-2">
                    {detail ? (
                      <button
                        type="button"
                        onClick={() => setDetail(null)}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)]"
                        aria-label="返回列表"
                      >
                        <ChevronLeft size={18} />
                      </button>
                    ) : null}
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-[var(--text-primary)]">
                        {detail ? '消息详情' : '云谷课堂'}
                      </p>
                      <p className="mt-0.5 text-xs text-[var(--text-tertiary)]">
                        {detail
                          ? messageTypeLabel(detail.messageType)
                          : count > 0
                            ? `${count} 条未读`
                            : '暂无未读消息'}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {!detail && count > 0 && (
                      <button
                        type="button"
                        onClick={markAll}
                        disabled={pending === 'all'}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium',
                          'text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]',
                          'disabled:cursor-not-allowed disabled:opacity-40',
                        )}
                      >
                        <CheckCheck size={14} />
                        {pending === 'all' ? '处理中…' : '一键已读'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={close}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-tertiary)] hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
                      aria-label="关闭"
                    >
                      <X size={16} />
                    </button>
                  </div>
                </div>

                {error && (
                  <div className="border-b border-[color:color-mix(in_srgb,var(--error)_30%,transparent)] bg-[color:color-mix(in_srgb,var(--error)_10%,transparent)] px-5 py-2 text-xs text-[var(--error)]">
                    {error}
                  </div>
                )}

                <div className="flex-1 overflow-y-auto">
                  {detail ? (
                    <div className="px-5 py-4">
                      <p className="text-base font-semibold leading-snug text-[var(--text-primary)]">
                        {detail.title || messageTypeLabel(detail.messageType)}
                      </p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-tertiary)]">
                        {detail.sendTime && (
                          <span className="tabular-nums">
                            {formatTime(detail.sendTime)}
                          </span>
                        )}
                        {detail.senderName && <span>{detail.senderName}</span>}
                      </div>
                      <p className="mt-4 whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--text-secondary)]">
                        {detail.content || '（这条消息没有正文）'}
                      </p>
                      {link && (
                        <button
                          type="button"
                          onClick={() => {
                            if (link.external) {
                              window.open(link.href, '_blank', 'noopener,noreferrer');
                            } else {
                              window.location.assign(link.href);
                            }
                          }}
                          className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-medium text-[var(--on-accent)]"
                        >
                          {link.external ? '打开链接' : '查看作业'}
                          <ExternalLink size={14} />
                        </button>
                      )}
                    </div>
                  ) : entries.length === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 py-10 text-center">
                      <Inbox size={28} className="text-[var(--text-tertiary)]" />
                      <p className="text-sm font-medium text-[var(--text-secondary)]">
                        没有未读消息
                      </p>
                      <p className="text-xs text-[var(--text-tertiary)]">
                        老师发布通知或作业有更新时，会出现在这里。
                      </p>
                    </div>
                  ) : (
                    <ul className="divide-y divide-[color:color-mix(in_srgb,var(--outline)_12%,transparent)]">
                      {entries.map((message) => (
                        <li key={message.id || message.messageId}>
                          <button
                            type="button"
                            onClick={() => openMessage(message)}
                            className={cn(
                              'flex w-full flex-col gap-1 px-5 py-3.5 text-left transition-colors',
                              'hover:bg-[var(--surface-container-high)]',
                              pending === message.messageId && 'opacity-50',
                            )}
                          >
                            <div className="flex items-center justify-between gap-3">
                              <span className="rounded-full bg-[var(--accent-muted)] px-2 py-0.5 text-[0.6875rem] font-semibold text-[var(--accent)]">
                                {messageTypeLabel(message.messageType)}
                              </span>
                              <span className="shrink-0 text-[0.6875rem] tabular-nums text-[var(--text-tertiary)]">
                                {formatTime(message.sendTime)}
                              </span>
                            </div>
                            <p className="truncate text-sm font-medium text-[var(--text-primary)]">
                              {message.title || messageTypeLabel(message.messageType)}
                            </p>
                            {message.content && (
                              <p className="line-clamp-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                                {message.content}
                              </p>
                            )}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}