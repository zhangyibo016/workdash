'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, Play, Search, Shield, ShieldOff } from 'lucide-react';

const HISTORY_KEY = 'personaldash.bili.history';

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(raw) ? raw.slice(0, 12) : [];
  } catch {
    return [];
  }
}

function formatDuration(text) {
  // API returns "mm:ss" or "h:mm:ss" already; numbers are seconds.
  if (typeof text !== 'number') return text || '';
  const total = Math.round(text);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function formatPlays(count) {
  const n = Number(count) || 0;
  if (n >= 100000000) return `${(n / 100000000).toFixed(1)}亿`;
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  return String(n);
}

function CardGrid({ items, onPlay }) {
  return (
    <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {items.map((item) => (
        <li key={item.bvid}>
          <button
            type="button"
            onClick={() => onPlay(item)}
            className="group flex w-full gap-3 rounded-lg border border-[var(--border-subtle)] p-2 text-left transition-colors hover:bg-[var(--surface-container-low)]"
          >
            <span className="relative aspect-video w-40 shrink-0 overflow-hidden rounded-md bg-black/20">
              {item.pic ? (
                <img
                  src={`/api/bili/stream?url=${encodeURIComponent(item.pic)}`}
                  alt=""
                  loading="lazy"
                  className="h-full w-full object-cover"
                />
              ) : null}
              <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1 text-[10px] text-white">
                {formatDuration(item.duration)}
              </span>
              <span className="absolute inset-0 hidden items-center justify-center bg-black/30 group-hover:flex">
                <Play size={28} className="text-white" />
              </span>
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-1 py-0.5">
              <span className="line-clamp-2 text-sm leading-snug text-[var(--text-primary)]">
                {item.title}
              </span>
              <span className="mt-auto text-xs text-[var(--text-tertiary)]">
                {item.author} · {formatPlays(item.play)}播放
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export default function BiliClient() {
  const [keyword, setKeyword] = useState('');
  const [results, setResults] = useState([]);
  const [popular, setPopular] = useState([]);
  const [related, setRelated] = useState([]);
  const [history, setHistory] = useState([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState(null);
  // Now playing: { bvid, title, cid, url, poster, quality, pages: [{cid,part}] }
  const [playing, setPlaying] = useState(null);
  const [activePart, setActivePart] = useState(0);
  const searchRef = useRef(null);
  const resultsRef = useRef(null);
  // 出口开关：proxy = 走 VPS（服务端经隧道出网），direct = 本机直连。只改服务端
  // 的 /api/bili 请求路径，页面逻辑与视频数据流不受影响。
  const [egress, setEgress] = useState(null);

  useEffect(() => {
    fetch('/api/bili/egress')
      .then((res) => res.json())
      .then((data) => setEgress(data?.mode === 'direct' ? 'direct' : 'proxy'))
      .catch(() => setEgress('proxy'));
  }, []);

  const toggleEgress = useCallback(async () => {
    const next = egress === 'proxy' ? 'direct' : 'proxy';
    setEgress(next); // 乐观更新，服务端不同意再回滚
    const res = await fetch('/api/bili/egress', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: next }),
    })
      .then((r) => r.json())
      .catch(() => null);
    if (res?.mode) setEgress(res.mode);
    else setEgress((prev) => (prev === 'proxy' ? 'direct' : 'proxy'));
  }, [egress]);

  useEffect(() => setHistory(loadHistory()), []);

  const search = useCallback(async (text) => {
    const q = text.trim();
    if (!q) return;
    setSearching(true);
    setError(null);
    try {
      const res = await fetch(`/api/bili/search?q=${encodeURIComponent(q)}`);
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.message || payload.error || res.status);
      setResults(payload.results || []);
      setRelated([]);
      setPlaying(null);
      setHistory((prev) => {
        const next = [q, ...prev.filter((item) => item !== q)].slice(0, 12);
        try {
          localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
        } catch { /* private mode */ }
        return next;
      });
    } catch (err) {
      setError(String(err.message || err));
    } finally {
      setSearching(false);
    }
  }, []);

  const loadPopular = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch('/api/bili/popular?pn=1');
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.message || payload.error || res.status);
      setPopular(payload.results || []);
    } catch (err) {
      setError(String(err.message || err));
    }
  }, []);

  useEffect(() => {
    loadPopular();
  }, [loadPopular]);

  /**
   * Play one video (or one 分P of it). Pages come from the video route;
   * `part` indexes into them so switching episodes reuses metadata.
   */
  const play = useCallback(async (item, part = 0, knownPages = null) => {
    setError(null);
    setActivePart(part);
    setPlaying((prev) => ({
      ...(prev && prev.bvid === item.bvid ? prev : item),
      ...item,
      loading: true,
      url: null,
      pages: knownPages || (prev && prev.bvid === item.bvid ? prev.pages : null),
    }));
    try {
      let pages = knownPages;
      let meta = item;
      if (!pages) {
        const res = await fetch(`/api/bili/video?bvid=${item.bvid}`);
        meta = await res.json();
        if (!res.ok) throw new Error(meta.message || res.status);
        pages = meta.pages || [];
        setRelated([]);
        if (pages.length > 0) {
          // 相关推荐在后台取，慢一点也不挡播放。
          fetch(`/api/bili/related?bvid=${item.bvid}`)
            .then((r) => r.json())
            .then((d) => setRelated(d.results || []))
            .catch(() => {});
        }
      }
      const cid = pages[part]?.cid;
      if (!cid) throw new Error('没有这一集');
      const playRes = await fetch(`/api/bili/play?bvid=${item.bvid}&cid=${cid}`);
      const playData = await playRes.json();
      if (!playRes.ok || !playData.url) throw new Error(playData.message || playData.error || playRes.status);
      setPlaying({
        bvid: item.bvid,
        title: meta.title || item.title,
        cid,
        url: playData.url,
        poster: meta.pic || item.pic,
        quality: playData.quality,
        pages,
        loading: false,
      });
    } catch (err) {
      setError(String(err.message || err));
      setPlaying(null);
    }
  }, []);

  const streamSrc = playing?.url ? `/api/bili/stream?url=${encodeURIComponent(playing.url)}` : null;
  const pages = playing?.pages || [];
  const hasParts = pages.length > 1;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--background)]">
      {/* Toolbar */}
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-3 py-2">
        {playing ? (
          <button
            type="button"
            onClick={() => setPlaying(null)}
            className="inline-flex min-h-9 items-center gap-1 rounded-md px-2 text-sm text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
          >
            <ChevronLeft size={16} />
            返回
          </button>
        ) : (
          <span className="px-1 text-sm font-medium text-[var(--text-primary)]">哔哩哔哩</span>
        )}
        <form
          className="ml-auto flex w-full max-w-xl items-center"
          onSubmit={(event) => {
            event.preventDefault();
            search(keyword);
            searchRef.current?.blur();
          }}
        >
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search
              size={14}
              className="pointer-events-none absolute left-2.5 text-[var(--text-tertiary)]"
              aria-hidden
            />
            <input
              ref={searchRef}
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜索视频"
              spellCheck={false}
              aria-label="搜索B站视频"
              className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--background)] pl-8 pr-3 text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent)]"
            />
          </div>
          <button
            type="submit"
            disabled={searching}
            className="ml-2 inline-flex h-9 shrink-0 items-center rounded-md border border-[var(--border-subtle)] px-3 text-sm text-[var(--text-primary)] hover:bg-[var(--surface-container-high)] disabled:opacity-50"
          >
            {searching ? '搜索中…' : '搜索'}
          </button>
        </form>

        <button
          type="button"
          onClick={toggleEgress}
          className={`ml-2 inline-flex h-9 shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2.5 text-sm hover:bg-[var(--surface-container-high)] ${egress === 'proxy' ? 'text-[var(--accent)]' : 'text-[var(--text-secondary)]'}`}
          aria-pressed={egress === 'proxy'}
          title={egress === 'proxy' ? '出网：走 VPS 代理（点击切直连）' : '出网：直连（点击切走 VPS 代理）'}
        >
          {egress === 'proxy' ? <Shield size={15} /> : <ShieldOff size={15} />}
          <span className="hidden lg:inline">{egress === 'proxy' ? '走VPS' : '直连'}</span>
        </button>
      </div>

      {error && (
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-3 py-2 text-xs text-[var(--text-primary)]">
          <span>出错了：{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="ml-auto rounded px-2 py-1 hover:bg-[var(--surface-container-high)]"
          >
            关闭
          </button>
        </div>
      )}

      {/* Player */}
      {playing && (
        <div className="shrink-0 border-b border-[var(--border-subtle)] bg-black">
          <div className="mx-auto flex w-full max-w-4xl flex-col">
            {streamSrc ? (
              <video
                key={streamSrc}
                controls
                autoPlay
                playsInline
                poster={playing.poster ? `/api/bili/stream?url=${encodeURIComponent(playing.poster)}` : undefined}
                className="aspect-video w-full bg-black"
                src={streamSrc}
              />
            ) : (
              <div className="flex aspect-video w-full items-center justify-center text-sm text-white/70">
                正在取流…
              </div>
            )}
            <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-white/80">
              <span className="min-w-0 flex-1 truncate">
                {playing.title}
                {hasParts ? ` · 第${activePart + 1}P ${pages[activePart]?.part || ''}` : ''}
              </span>
              {playing.quality ? <span className="shrink-0">{playing.quality}P</span> : null}
            </div>
          </div>
        </div>
      )}

      {/* 选集（多P/系列） */}
      {playing && hasParts && (
        <div className="shrink-0 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-3 py-2">
          <div className="flex gap-1.5">
            {pages.map((page, index) => (
              <button
                key={page.cid}
                type="button"
                onClick={() => play(playing, index, pages)}
                className={`shrink-0 rounded-full border px-3 py-1 text-xs ${
                  index === activePart
                    ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)]'
                }`}
              >
                P{index + 1} {page.part}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Results / popular / related */}
      <div ref={resultsRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {results.length === 0 && !searching && !playing ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-[var(--text-secondary)]">热门视频</p>
            <CardGrid items={popular} onPlay={play} />
          </div>
        ) : results.length > 0 ? (
          <CardGrid items={results} onPlay={play} />
        ) : null}

        {playing && related.length > 0 && (
          <div className="mt-5">
            <p className="mb-2 text-sm text-[var(--text-secondary)]">相关推荐</p>
            <CardGrid items={related} onPlay={play} />
          </div>
        )}
      </div>
    </div>
  );
}
