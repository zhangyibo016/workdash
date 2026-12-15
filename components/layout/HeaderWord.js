'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  BookOpen,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  House,
} from 'lucide-react';

const ROTATE_MS = 30_000;

/**
 * 顶栏单词轮播：把英语学习中心的学习项（仅单词）每隔 30 秒换一个
 * 显示在全局顶栏，帮助记忆。点击单词不跳页，而是弹出一个小卡片，
 * 卡片里能看到释义/例句，并带快捷操作（上一个/下一个/复制/今日复习/学习中心）。
 * 数据走 /api/english/words（服务端代理边车），边车不可用时静默留空。
 */
export default function HeaderWord() {
  const router = useRouter();
  const [words, setWords] = useState([]);
  const [index, setIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const wrapRef = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/english/words', {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((r) => r.json())
      .then((data) => {
        const list = Array.isArray(data?.items) ? data.items : [];
        if (list.length) setWords(list);
      })
      .catch(() => {
        /* 边车不可用时静默留空 */
      });
    return () => controller.abort();
  }, []);

  const n = words.length;

  useEffect(() => {
    if (n < 2) return undefined;
    const timer = setInterval(() => setIndex((i) => (i + 1) % n), ROTATE_MS);
    return () => clearInterval(timer);
  }, [n]);

  // 点卡片外 / Esc 关闭
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target))
        setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!n) return null;
  const item = words[index % n] || {};
  const word = String(item.text || '');
  if (!word) return null;

  const prev = () => setIndex((i) => (i - 1 + n) % n);
  const next = () => setIndex((i) => (i + 1) % n);

  const copy = async () => {
    const text = `${word}${item.meaning_zh ? ` · ${item.meaning_zh}` : ''}${
      item.example_en ? `\n${item.example_en}` : ''
    }`;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard 不可用时忽略 */
    }
  };

  const actionBtn =
    'flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-tertiary)] hover:text-[var(--text-primary)]';

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={`${word}${item.meaning_zh ? ` · ${item.meaning_zh}` : ''}（点击查看卡片）`}
        className="group relative flex min-w-0 items-center gap-2 overflow-hidden rounded-full border border-[var(--outline-variant)] bg-[var(--bg-tertiary)] px-3.5 py-1.5 text-sm transition-colors hover:border-[var(--accent)]"
      >
        <BookOpen size={18} className="shrink-0 text-[var(--accent)]" />
        <span
          key={`w-${item.id}`}
          className="animate-fade-in max-w-[34vw] truncate text-lg leading-none font-bold text-[var(--text-primary)] md:max-w-none"
        >
          {word}
        </span>
        {item.meaning_zh ? (
          <span
            key={`m-${item.id}`}
            className="animate-fade-in hidden max-w-[24vw] truncate text-[13px] text-[var(--text-secondary)] md:inline"
          >
            {item.meaning_zh}
          </span>
        ) : null}
        <span
          className="shrink-0 text-[11px] tabular-nums text-[var(--text-tertiary)]"
          title={`${index + 1}/${n}`}
        >
          {index + 1}/{n}
        </span>
        <span
          key={`bar-${item.id}`}
          className="wd-word-tick pointer-events-none absolute bottom-0 left-2 right-2 h-px bg-[var(--accent)]"
        />
      </button>

      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-[var(--outline-variant)] bg-[var(--surface-card)] shadow-[var(--shadow-lg)]">
          <div className="p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-lg font-bold leading-tight text-[var(--text-primary)]">
                  {word}
                </div>
                {item.meaning_zh && (
                  <div className="mt-1 text-sm text-[var(--text-secondary)]">
                    {item.meaning_zh}
                  </div>
                )}
              </div>
              <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-tertiary)]">
                {index + 1}/{n}
              </span>
            </div>
            {item.example_en && (
              <div className="mt-2 rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-2 text-[13px] italic leading-relaxed text-[var(--text-secondary)]">
                {item.example_en}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1 border-t border-[var(--outline-variant)] p-2">
            <button type="button" onClick={prev} className={actionBtn}>
              <ChevronLeft size={14} /> 上一个
            </button>
            <button type="button" onClick={next} className={actionBtn}>
              下一个 <ChevronRight size={14} />
            </button>
            <button type="button" onClick={copy} className={actionBtn}>
              {copied ? (
                <Check size={14} className="text-[var(--success)]" />
              ) : (
                <Copy size={14} />
              )}
              {copied ? '已复制' : '复制'}
            </button>
            <button
              type="button"
              onClick={() => router.push('/english?view=today')}
              className={actionBtn}
            >
              <CalendarDays size={14} /> 今日复习
            </button>
            <button
              type="button"
              onClick={() => router.push('/english')}
              className={actionBtn}
            >
              <House size={14} /> 学习中心
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
