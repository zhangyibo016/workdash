'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookmarkPlus,
  Clock,
  ExternalLink,
  Globe,
  Home,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Star,
  X,
} from 'lucide-react';
import { normalizeAddressInput, resolveSearchUrl } from '@/lib/browser/urlPolicy';
import { targetFromProxyHref, toProxyPath } from '@/lib/browser/proxyPath';
import { pushEgress, readEgressStatus } from '@/lib/browser/egressClient';
import EgressToggle from '@/components/browser/EgressToggle';
import {
  BLANK_URL,
  activateTab,
  canGoBack,
  canGoForward,
  closeTab,
  commitNavigation,
  currentUrl,
  goForward,
  goBack,
  goHome,
  hostOf,
  isBookmarked,
  isTabBurst,
  loadSessionId,
  loadSettings,
  loadState,
  normalizeState,
  openTab,
  removeBookmark,
  requestNewTab,
  safeStoredEgress,
  sandboxFor,
  saveSettings,
  saveState,
  setTabMode,
  toggleBookmark,
} from '@/lib/browser/browserState';
import { ERROR_COPY } from '@/lib/browser/errorPage';
import { cn } from '@/lib/utils';

/** Return destination for the "WorkDash" button, same idea as the frame pages. */
const RETURN_TO_KEY = 'personaldash.browser.returnTo';

/** Only the search-engine preference is build-time readable by the client. */
function clientSearchUrl() {
  return resolveSearchUrl(process.env.NEXT_PUBLIC_BROWSER_SEARCH_ENGINE);
}

function safeInternalPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return null;
  return value;
}

/** 面板底部那行：现在走哪儿、能不能改、改完影响哪些请求。 */
function egressSummary(egress) {
  if (egress.status === 'error') {
    return '读不到当前设置（看板接口没有应答）。下面填的地址照样会尝试登记。';
  }
  if (egress.pinned) {
    return `这个部署已经固定出口代理：${egress.pinned}（BROWSER_PROXY_UPSTREAM_URL）。服务端说了算，下面填的不生效。`;
  }
  if (egress.userAllowed === false) {
    return '这个部署不让页面自己指定出口（BROWSER_PROXY_USER_EGRESS=false），流量一律由容器直连。';
  }
  if (egress.backend === 'missing') {
    return '这个镜像里没有 undici，代理那一跳用不了；把 undici 装进依赖再重建镜像才行。';
  }
  if (egress.proxy) {
    return `现在：这一条标签页都走 ${egress.proxy}。记在服务端内存里，按标签页隔离，进程重启就没了；网页、图片、接口、视频分片都算。`;
  }
  return '现在：直连。填一个 http(s) 代理地址试试 —— 容器直连不到的 CDN（超时那种）走代理常能打开。在容器里写 127.0.0.1 是容器自己，宿主机的代理写 host.docker.internal。';
}

export default function BrowserClient() {
  // localStorage is only readable after mount. Starting from the default state
  // and restoring in an effect keeps the server and client markup identical —
  // restoring during the first render would hydrate against a different tab set.
  const [state, setState] = useState(() => normalizeState(null));
  const [settings, setSettings] = useState(() => loadSettings());
  const [hydrated, setHydrated] = useState(false);
  const [session, setSession] = useState('');
  const [returnTo, setReturnTo] = useState('/');
  const [draft, setDraft] = useState('');
  // Where the frame actually is: link clicks inside it never come through here.
  const [framedUrl, setFramedUrl] = useState(BLANK_URL);
  const [loading, setLoading] = useState(false);
  // The iframe cleared itself to white and has not finished loading. Kept apart
  // from `loading` only in the sense that this one gets a hard deadline: a page
  // that never fires `load` must not leave a silent white pane forever.
  const [slowLoad, setSlowLoad] = useState(false);
  // A proxied document told us it finished loading with nothing visible in it.
  // Without this, the only symptom is the blank pane the report is about.
  const [blankFrame, setBlankFrame] = useState(null);
  const [notice, setNotice] = useState(null);
  const [panel, setPanel] = useState(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  // 出网代理（这一条标签页的流量从哪儿出去）。地址由服务端按会话记着，这里只放能
  // 安全回显的部分：脱敏后的字符串。带密码的地址不进 React 之外的任何持久化存储。
  const [egress, setEgress] = useState({
    status: 'unknown',
    proxy: null,
    pinned: null,
    userAllowed: true,
    backend: 'unknown',
  });
  const [egressDraft, setEgressDraft] = useState('');
  const [egressBusy, setEgressBusy] = useState(false);
  // 每个会话只做一次“把本地存的地址补登记到服务端”，不然每次 session 变化都可能
  // 覆盖掉刚在服务端设好的那条。
  const egressArmedRef = useRef('');
  const frameRef = useRef(null);
  // openTab 请求的时间戳：一个页面在 2 秒里要第 5 个标签，基本可以确定是脚本在循环，
  // 不是用户点了 5 次链接。
  const openBurstRef = useRef([]);
  const openSeenRef = useRef('');
  const searchRef = useRef(null);
  const loadTimerRef = useRef(null);
  const searchUrl = useMemo(() => clientSearchUrl(), []);

  /** How long a navigation may sit with no `load` before we admit it is slow. */
  const SLOW_LOAD_MS = 20000;

  const stopLoadTimer = useCallback(() => {
    if (loadTimerRef.current) {
      clearTimeout(loadTimerRef.current);
      loadTimerRef.current = null;
    }
  }, []);

  /**
   * A navigation just started. Show that instead of an unexplained white pane,
   * and arm the deadline that offers an escape hatch when `load` never comes.
   * Called for toolbar navigation (address/search/back/forward/home/reload) and
   * again when a link inside the frame reports that it is unloading.
   */
  const beginFrameLoad = useCallback(() => {
    stopLoadTimer();
    setLoading(true);
    setSlowLoad(false);
    setBlankFrame(null);
    loadTimerRef.current = setTimeout(() => setSlowLoad(true), SLOW_LOAD_MS);
  }, [SLOW_LOAD_MS, stopLoadTimer]);

  const finishFrameLoad = useCallback(() => {
    stopLoadTimer();
    setLoading(false);
    setSlowLoad(false);
  }, [stopLoadTimer]);

  useEffect(() => () => stopLoadTimer(), [stopLoadTimer]);

  const tab = useMemo(
    () => state.tabs.find((item) => item.id === state.activeTabId) || state.tabs[0],
    [state],
  );
  const url = tab ? currentUrl(tab) : BLANK_URL;

  useEffect(() => {
    setState(loadState());
    setSession(loadSessionId());
    setHydrated(true);

    // A `/browser?url=…` entry must not be swallowed: the active tab already
    // exists, so adopt the link into it instead of showing an empty window and
    // leaving the caller wondering why “the site would not open”.
    let urlParam = '';
    try {
      urlParam = new URL(window.location.href).searchParams.get('url') || '';
    } catch {
      /* unreachable */
    }
    if (urlParam) {
      const wanted = normalizeAddressInput(urlParam, { searchUrl: clientSearchUrl() });
      if (wanted) setState((prev) => commitNavigation(prev, prev.activeTabId, wanted, hostOf(wanted)));
      // Drop the parameter once taken. Leaving it in the bar means reloading
      // later jumps back to that first page and discards where the user has
      // since browsed to.
      try {
        const clean = new URL(window.location.href);
        clean.searchParams.delete('url');
        window.history.replaceState(null, '', `${clean.pathname}${clean.search}${clean.hash}`);
      } catch {
        /* unreachable */
      }
    }

    let target = null;
    try {
      target = safeInternalPath(sessionStorage.getItem(RETURN_TO_KEY));
      sessionStorage.removeItem(RETURN_TO_KEY);
    } catch {
      /* private mode: fall through */
    }
    if (!target && document.referrer) {
      try {
        const referrer = new URL(document.referrer);
        if (referrer.origin === window.location.origin) {
          target = `${referrer.pathname}${referrer.search}${referrer.hash}`;
        }
      } catch {
        /* ignore bad referrers */
      }
    }
    setReturnTo(target || '/');
  }, []);

  useEffect(() => {
    if (hydrated) saveState(state);
  }, [state, hydrated]);

  useEffect(() => {
    if (hydrated) saveSettings(settings);
  }, [settings, hydrated]);

  /**
   * 出网代理：读回这个会话现在走哪儿，并把本地存的地址补登记一次。
   *
   * 服务端是事实来源。刷新时 session id 不变（sessionStorage），服务端的记录也还在，
   * 所以带账号密码的地址根本不需要写进浏览器存储就能一直生效 —— 这里拿回来的是
   * 脱敏后的显示值。只有「换了新的看板标签页（新 session）」时才需要把本地存的那个
   * 不含凭据的地址再报一次，`egressArmedRef` 保证每个会话只补这一回。
   */
  useEffect(() => {
    if (!hydrated || !session) return undefined;
    let cancelled = false;
    (async () => {
      const res = await readEgressStatus(session);
      if (cancelled) return;
      if (!res.ok) {
        setEgress((prev) => ({ ...prev, status: 'error' }));
        return;
      }
      setEgress({
        status: 'ready',
        proxy: res.proxy || null,
        pinned: res.pinned || null,
        userAllowed: res.userAllowed !== false,
        backend: res.backend || 'unknown',
      });
      const stored = settings.egressProxy;
      if (
        !res.proxy &&
        !res.pinned &&
        res.userAllowed !== false &&
        stored &&
        egressArmedRef.current !== session
      ) {
        egressArmedRef.current = session;
        const pushed = await pushEgress(session, stored);
        if (!cancelled && pushed.ok) {
          setEgress((prev) => ({ ...prev, proxy: pushed.proxy || null }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hydrated, session, settings.egressProxy]);

  /** 应用（空值即清除）一格的出网代理地址。 */
  const applyEgress = useCallback(
    async (value) => {
      if (!session) return;
      setEgressBusy(true);
      const res = await pushEgress(session, value);
      setEgressBusy(false);
      if (res.ok) {
        egressArmedRef.current = session;
        setEgress((prev) => ({ ...prev, status: 'ready', proxy: res.proxy || null }));
        // 存的那份必须是去掉凭据的：兼容模式下被代理的页面和这个看板同源。
        setSettings((prev) => ({ ...prev, egressProxy: safeStoredEgress(value) }));
        setNotice({
          kind: 'info',
          text: res.proxy
            ? `这个标签页的出网流量走 ${res.proxy}`
            : '这个标签页恢复直连。',
        });
        return;
      }
      if (res.error === 'egress_pinned') {
        setEgress((prev) => ({ ...prev, status: 'pinned', pinned: res.proxy || prev.pinned }));
      }
      setNotice({
        kind: 'info',
        text: res.message || `出网代理没有生效：${res.error || '未知原因'}`,
      });
    },
    [session],
  );

  /**
   * The address bar follows the frame. Typing wins: rewriting `draft` on every
   * framed URL would move the caret out from under someone mid-address.
   */
  useEffect(() => {
    setFramedUrl(url);
    if (document.activeElement !== searchRef.current) setDraft(url);
  }, [url, tab?.id]);

  /**
   * Proxied documents post their own location back (see the shim in
   * lib/browser/rewrite.js). `event.source` is checked against the frame:
   * without it any embedded page could set the address bar text, and a wrong
   * address bar is a phishing prize.
   */
  useEffect(() => {
    function onMessage(event) {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data;
      if (!data || typeof data.type !== 'string') return;
      // The shim inside the frame is the only thing that can see a blank
      // document when the frame is sandboxed into an opaque origin, where the
      // parent's `contentDocument` is null. It reports; the parent explains.
      if (data.type === 'workdash.browser.loading') {
        beginFrameLoad();
        return;
      }
      if (data.type === 'workdash.browser.blank') {
        const resolved = targetFromProxyHref(data.href || '');
        finishFrameLoad();
        setBlankFrame({ href: resolved?.target || '' });
        return;
      }
      if (data.type !== 'workdash.browser.navigate' && data.type !== 'workdash.browser.openTab') return;
      const resolved = targetFromProxyHref(data.href || '');
      if (!resolved) return;
      const target = resolved.target;
      if (data.type === 'workdash.browser.openTab') {
        // 时间戳这一层放在更新之外：它不需要标签状态，而横幅要在这里就能说出口。
        const now = Date.now();
        const stamp = `${target}|${now}`;
        if (openSeenRef.current === stamp) return; // StrictMode 会把更新函数调两遍
        openSeenRef.current = stamp;
        if (isTabBurst(openBurstRef.current, now)) {
          openBurstRef.current = [...openBurstRef.current.filter((t) => now - t < 2000), now];
          // 页面在按定时器反复要新标签页（广告脚本，或拿到 null 后重试的 window.open）。
          // 最不该做的事是把用户正在看的那一页导航走，所以只拦不改。
          setNotice({ kind: 'info', text: `${hostOf(target)} 在反复要求打开新标签页，已拦截多余的那些。` });
          return;
        }
        openBurstRef.current = [...openBurstRef.current.filter((t) => now - t < 2000), now];
        // 标签状态那一层必须用 `prev` 来算：同一 tick 里可能连着好几条（用户快速连点、
        // 脚本循环），闭包里的 state 是旧的，直接 setState(新状态) 会让后一条覆盖前一条
        // —— 8 次请求只剩 1 个标签，那是比“多开”更烦人的错。
        setState((prev) => {
          const decision = requestNewTab(prev, target, { now, recent: openBurstRef.current.slice(0, -1) });
          if (decision.reason === 'limit') {
            // 到了 12 个标签的上限：这条链接在当前标签里打开，而不是丢掉。
            const active = prev.tabs.find((t) => t.id === prev.activeTabId) || prev.tabs[0];
            return active ? commitNavigation(prev, active.id, target, hostOf(target)) : prev;
          }
          return decision.state;
        });
        return;
      }
      setState((prev) => {
        const active = prev.tabs.find((t) => t.id === prev.activeTabId) || prev.tabs[0];
        if (!active || currentUrl(active) === target) return prev;
        return commitNavigation(prev, active.id, target, hostOf(target));
      });
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // 处理函数只碰 refs 与 setState 的函数式更新，不读闭包里的 state，所以挂一次就够。
  }, [beginFrameLoad, finishFrameLoad]);

  const src = useMemo(() => {
    if (!url || !session) return '';
    // `direct` is the escape hatch for sites that break under rewriting: it is
    // the bare origin, so most of them will simply refuse to frame.
    if (tab?.mode === 'direct') return url;
    try {
      return toProxyPath(session, url);
    } catch {
      return '';
    }
  }, [url, session, tab?.mode]);

  // Every URL/key change is a fresh white moment in the frame; say so until the
  // document's `load` event (or the shim) arrives.
  useEffect(() => {
    if (!src) {
      finishFrameLoad();
      return;
    }
    beginFrameLoad();
  }, [src, reloadNonce, tab?.id, tab?.mode, settings.allowSameOrigin, beginFrameLoad, finishFrameLoad]);

  const onFrameLoad = useCallback(() => {
    finishFrameLoad();
  }, [finishFrameLoad]);

  const navigate = useCallback((target, title) => {
    if (!target) return;
    beginFrameLoad();
    setState((prev) => commitNavigation(prev, prev.activeTabId, target, title || hostOf(target)));
    setNotice(null);
    setPanel(null);
  }, [beginFrameLoad]);

  /**
   * Go somewhere the user typed. Navigation starts immediately: the old code
   * ran a blocking `HEAD` probe first, so a site that is merely slow (or whose
   * HEAD hangs) left the viewport on the previous page — visually a blank pane
   * — for the whole proxy timeout before the GET was even attempted. The proxy
   * already renders a readable error document for failed navigations, so the
   * probe added latency without adding an answer.
   */
  const submitAddress = useCallback(
    (raw) => {
      const normalized = normalizeAddressInput(raw, { searchUrl });
      if (!normalized) {
        setNotice({ reason: 'bad_url' });
        return;
      }
      navigate(normalized);
    },
    [navigate, searchUrl],
  );

  const newTab = useCallback(() => {
    setState((prev) => openTab(prev));
  }, []);

  const shownUrl = framedUrl || url;
  const bookmarked = isBookmarked(state, shownUrl);

  const icon =
    'inline-flex min-h-9 min-w-9 items-center justify-center rounded-md px-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)] disabled:opacity-35 disabled:hover:bg-transparent';

  if (!hydrated) {
    // One stable skeleton instead of a mismatched toolbar; the effect above runs
    // before the first paint settles.
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--background)]">
        <div className="h-[104px] shrink-0 animate-pulse border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)]" />
        <div className="flex-1" />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--background)]">
      {/* Tab strip */}
      <div className="flex shrink-0 items-stretch gap-1 border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-2 pt-1">
        <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
          {state.tabs.map((item) => {
            const active = item.id === state.activeTabId;
            const label = item.title || (item.url ? hostOf(item.url) : 'New Tab');
            return (
              <div
                key={item.id}
                className={cn(
                  'group flex max-w-[220px] min-w-[110px] shrink-0 items-center gap-1 rounded-t-md border border-b-0 px-2 text-sm',
                  active
                    ? 'border-[var(--border-subtle)] bg-[var(--background)] text-[var(--text-primary)]'
                    : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)]',
                )}
              >
                <button
                  type="button"
                  onClick={() => setState((prev) => activateTab(prev, item.id))}
                  className="min-w-0 flex-1 truncate py-2 text-left"
                  title={label}
                >
                  {label}
                </button>
                <button
                  type="button"
                  onClick={() => setState((prev) => closeTab(prev, item.id))}
                  className="rounded p-0.5 text-[var(--text-tertiary)] opacity-0 hover:text-[var(--text-primary)] focus:opacity-100 group-hover:opacity-100"
                  aria-label={`Close ${label}`}
                >
                  <X size={13} />
                </button>
              </div>
            );
          })}
        </div>
        <button
          type="button"
          onClick={newTab}
          className={`${icon} shrink-0 self-center`}
          aria-label="New tab"
          title="New tab"
        >
          <Plus size={16} />
        </button>
      </div>

      {/* Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-2 py-1.5">
        <button
          type="button"
          onClick={() => setState((prev) => goBack(prev, prev.activeTabId))}
          className={icon}
          disabled={!canGoBack(tab)}
          aria-label="Back"
        >
          <ArrowLeft size={16} />
        </button>
        <button
          type="button"
          onClick={() => setState((prev) => goForward(prev, prev.activeTabId))}
          className={icon}
          disabled={!canGoForward(tab)}
          aria-label="Forward"
        >
          <ArrowRight size={16} />
        </button>
        <button
          type="button"
          onClick={() => setReloadNonce((n) => n + 1)}
          className={icon}
          aria-label="Reload"
        >
          <RefreshCw size={15} className={loading ? 'animate-spin' : undefined} />
        </button>
        <button
          type="button"
          onClick={() => setState((prev) => goHome(prev, prev.activeTabId))}
          className={icon}
          aria-label="Start page"
          title="Start page"
        >
          <Home size={15} />
        </button>

        <form
          className="order-last basis-full sm:order-none sm:basis-auto sm:flex-1"
          onSubmit={(event) => {
            event.preventDefault();
            submitAddress(draft);
            searchRef.current?.blur();
          }}
        >
          <div className="relative flex min-w-0 items-center">
            <Search
              size={14}
              className="pointer-events-none absolute left-2.5 text-[var(--text-tertiary)]"
              aria-hidden
            />
            <input
              ref={searchRef}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onFocus={(event) => event.target.select()}
              placeholder="Search or enter address"
              spellCheck={false}
              autoComplete="off"
              aria-label="Search or enter address"
              className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--background)] pl-8 pr-3 text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent)]"
            />
          </div>
        </form>

        <EgressToggle session={session} className={icon} />

        <button
          type="button"
          onClick={() => setState((prev) => toggleBookmark(prev, { ...tab, url: shownUrl }))}
          className={icon}
          aria-label={bookmarked ? 'Remove bookmark' : 'Add bookmark'}
          aria-pressed={bookmarked}
          title={bookmarked ? 'Remove bookmark' : 'Bookmark this page'}
        >
          <Star size={15} className={bookmarked ? 'fill-[var(--accent)] text-[var(--accent)]' : undefined} />
        </button>
        <button
          type="button"
          onClick={() => setPanel((prev) => (prev === 'recents' ? null : 'recents'))}
          className={icon}
          aria-label="Recent visits"
          aria-expanded={panel === 'recents'}
          title="Recent visits"
        >
          <Clock size={15} />
        </button>
        <a
          href={shownUrl || undefined}
          target="_blank"
          rel="noreferrer"
          className={`${icon} ${shownUrl ? '' : 'pointer-events-none opacity-35'}`}
          aria-label="Open in a new browser tab"
          title="Open in a new browser tab — for sites the proxy cannot render"
        >
          <ExternalLink size={15} />
        </a>
        <button
          type="button"
          onClick={() =>
            setSettings((prev) => ({ ...prev, allowSameOrigin: !prev.allowSameOrigin }))
          }
          className={`${icon} ${settings.allowSameOrigin ? 'text-[var(--accent)]' : ''}`}
          aria-pressed={settings.allowSameOrigin}
          title={
            settings.allowSameOrigin
              ? 'Compatible mode (default): proxied pages run on this origin, so they can read this dashboard’s storage. Click to isolate them — some sites then render blank because localStorage throws.'
              : 'Isolated: proxied pages cannot touch this dashboard, and sites that touch localStorage go blank. Click for compatible mode.'
          }
        >
          {settings.allowSameOrigin ? <ShieldAlert size={15} /> : <Shield size={15} />}
        </button>
        <button
          type="button"
          onClick={() => {
            setEgressDraft(settings.egressProxy || egress.proxy || '');
            setPanel((prev) => (prev === 'egress' ? null : 'egress'));
          }}
          className={`${icon} ${egress.proxy || egress.pinned ? 'text-[var(--accent)]' : ''}`}
          aria-label="Egress proxy"
          aria-expanded={panel === 'egress'}
          aria-pressed={Boolean(egress.proxy || egress.pinned)}
          title={
            egress.proxy
              ? `Egress proxy: ${egress.proxy} — click to change`
              : 'Route this tab strip’s traffic through a proxy address (this container cannot reach some CDNs directly)'
          }
        >
          <Globe size={15} />
        </button>
        <button
          type="button"
          onClick={() =>
            setState((prev) =>
              setTabMode(prev, prev.activeTabId, tab?.mode === 'direct' ? 'proxy' : 'direct'),
            )
          }
          className={`${icon} hidden text-xs sm:inline-flex`}
          title={
            tab?.mode === 'direct'
              ? 'Load through the dashboard proxy'
              : 'Load without rewriting (most sites refuse to be framed)'
          }
        >
          {tab?.mode === 'direct' ? 'Direct' : 'Proxy'}
        </button>
        <a href={returnTo} className={`${icon} gap-1.5 px-2 text-sm`} title="Back to WorkDash">
          <ArrowLeft size={15} />
          <span className="hidden md:inline">WorkDash</span>
        </a>
      </div>

      {/* Bookmarks bar */}
      {settings.bookmarksBar && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--background)] px-2 py-1">
          {state.bookmarks.length === 0 ? (
            <span className="px-1 text-xs text-[var(--text-tertiary)]">
              No bookmarks yet — the star saves this page
            </span>
          ) : (
            state.bookmarks.map((item) => (
              <span key={item.id} className="group flex shrink-0 items-center">
                <button
                  type="button"
                  onClick={() => navigate(item.url, item.title)}
                  className="max-w-[180px] truncate rounded px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)]"
                  title={item.url}
                >
                  {item.title}
                </button>
                <button
                  type="button"
                  onClick={() => setState((prev) => removeBookmark(prev, item.id))}
                  className="rounded px-0.5 text-[var(--text-tertiary)] opacity-0 hover:text-[var(--text-primary)] focus:opacity-100 group-hover:opacity-100"
                  aria-label={`Remove ${item.title}`}
                >
                  <X size={11} />
                </button>
              </span>
            ))
          )}
          <button
            type="button"
            onClick={() => setState((prev) => toggleBookmark(prev, { ...tab, url: shownUrl }))}
            className={`${icon} ml-auto min-h-7 shrink-0 px-1`}
            aria-label="Bookmark this page"
          >
            <BookmarkPlus size={13} />
          </button>
        </div>
      )}

      {/* Recents */}
      {panel === 'recents' && (
        <div className="max-h-56 shrink-0 overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] p-2">
          {state.recents.length === 0 ? (
            <p className="px-1 py-2 text-xs text-[var(--text-tertiary)]">Nothing here yet.</p>
          ) : (
            <ul className="grid gap-1 sm:grid-cols-2">
              {state.recents.map((item) => (
                <li key={item.url}>
                  <button
                    type="button"
                    onClick={() => navigate(item.url, item.title)}
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--surface-container-high)]"
                  >
                    <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">
                      {item.title}
                    </span>
                    <span className="shrink-0 truncate text-[var(--text-tertiary)]">
                      {hostOf(item.url)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {panel === 'egress' && (
        <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-3 py-2">
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              applyEgress(egressDraft.trim());
            }}
          >
            <label className="text-xs text-[var(--text-secondary)]" htmlFor="wd-egress-proxy">
              出网代理
            </label>
            <input
              id="wd-egress-proxy"
              value={egressDraft}
              onChange={(event) => setEgressDraft(event.target.value)}
              placeholder="http://host.docker.internal:7890"
              spellCheck={false}
              autoComplete="off"
              className="min-w-[220px] flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--background)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
            />
            <button
              type="submit"
              disabled={egressBusy || egress.userAllowed === false || Boolean(egress.pinned)}
              className={`${icon} border border-[var(--border-subtle)] px-2 text-xs`}
            >
              应用
            </button>
            <button
              type="button"
              disabled={egressBusy}
              onClick={() => {
                setEgressDraft('');
                applyEgress('');
              }}
              className={`${icon} border border-[var(--border-subtle)] px-2 text-xs`}
            >
              直连
            </button>
          </form>
          <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--text-tertiary)]">
            {egressSummary(egress)}
          </p>
        </div>
      )}

      {notice && (
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-3 py-2 text-xs">
          <span className="text-[var(--text-primary)]">
            {notice.text
              ? notice.text
              : notice.note === 'downgraded'
                ? 'This service did not answer on HTTPS, so it was loaded over plain HTTP.'
                : ERROR_COPY[notice.reason] || 'The proxy could not load this page.'}
          </span>
          {notice.status ? (
            <span className="shrink-0 text-[var(--text-tertiary)]">{notice.status}</span>
          ) : null}
          <button
            type="button"
            onClick={() => setNotice(null)}
            className={`${icon} ml-auto min-h-6 shrink-0 px-1`}
            aria-label="Dismiss"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* The shim inside a proxied page reports a finished-but-empty document.
          This is the "browser is blank" complaint with the possible causes and
          one-click ways out, instead of leaving the white pane unexplained. */}
      {blankFrame && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-container-low)] px-3 py-2 text-xs">
          <AlertTriangle size={14} className="shrink-0 text-[var(--accent)]" aria-hidden />
          <span className="min-w-0 flex-1 text-[var(--text-primary)]">
            {settings.allowSameOrigin
              ? '页面加载完成，但内容区是空的。可能是站点需要登录、脚本被拦，或它自己渲染失败。'
              : '页面加载完成，但内容区是空的。隔离模式会让站点读 localStorage 时直接抛错，很多站点因此白屏。'}
          </span>
          {settings.allowSameOrigin ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setState((prev) => setTabMode(prev, prev.activeTabId, tab?.mode === 'direct' ? 'proxy' : 'direct'));
                  setBlankFrame(null);
                }}
                className={`${icon} shrink-0 border border-[var(--border-subtle)] px-2`}
              >
                {tab?.mode === 'direct' ? '改走代理' : '直接加载'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setReloadNonce((n) => n + 1);
                  setBlankFrame(null);
                }}
                className={`${icon} shrink-0 border border-[var(--border-subtle)] px-2`}
              >
                重新加载
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                setSettings((prev) => ({ ...prev, allowSameOrigin: true }));
                setBlankFrame(null);
              }}
              className={`${icon} shrink-0 border border-[var(--border-subtle)] px-2`}
            >
              切到兼容模式
            </button>
          )}
          <a
            href={shownUrl || undefined}
            target="_blank"
            rel="noreferrer"
            className={`${icon} shrink-0 px-2 underline`}
          >
            新标签打开
          </a>
          <button
            type="button"
            onClick={() => setBlankFrame(null)}
            className={`${icon} min-h-6 shrink-0 px-1`}
            aria-label="Dismiss"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Viewport */}
      {url && src ? (
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <iframe
            key={`${tab?.id}:${reloadNonce}:${tab?.mode}:${settings.allowSameOrigin ? 'compat' : 'isolated'}`}
            ref={frameRef}
            src={src}
            title={tab?.title || 'Browser'}
            className="block h-full min-h-0 w-full border-0 bg-white"
            sandbox={sandboxFor(settings)}
            allow="clipboard-read; clipboard-write"
            referrerPolicy="no-referrer"
            onLoad={onFrameLoad}
          />
          {/* A slow navigation used to be indistinguishable from a broken one:
              the frame goes white and nothing says whether work is happening. */}
          {(loading || slowLoad) && (
            <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center p-2">
              <div className="pointer-events-auto flex max-w-full flex-wrap items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--surface-container)] px-3 py-1.5 text-xs text-[var(--text-primary)] shadow">
                <RefreshCw size={13} className="shrink-0 animate-spin" aria-hidden />
                <span className="min-w-0 truncate">
                  {slowLoad ? `${hostOf(url)} 加载较慢…` : `正在打开 ${hostOf(url)}…`}
                </span>
                {slowLoad && (
                  <>
                    <button
                      type="button"
                      onClick={() => setReloadNonce((n) => n + 1)}
                      className="shrink-0 underline"
                    >
                      重试
                    </button>
                    <a
                      href={shownUrl || undefined}
                      target="_blank"
                      rel="noreferrer"
                      className="shrink-0 underline"
                    >
                      新标签打开
                    </a>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      ) : (
        <StartPage
          recents={state.recents}
          bookmarks={state.bookmarks}
          searchHost={(() => {
            try {
              return new URL(searchUrl).host;
            } catch {
              return searchUrl;
            }
          })()}
          onSearch={(text) => submitAddress(text)}
          onOpen={navigate}
          onNewTab={newTab}
        />
      )}
    </div>
  );
}

function StartPage({ recents, bookmarks, searchHost, onSearch, onOpen, onNewTab }) {
  const [text, setText] = useState('');
  const suggestions = (bookmarks.length ? bookmarks : recents).slice(0, 8);

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 py-10 sm:py-16">
      <div className="w-full max-w-xl">
        <h1 className="mb-1 text-center text-xl font-semibold text-[var(--text-primary)]">Browser</h1>
        <p className="mb-6 text-center text-sm text-[var(--text-secondary)]">
          Pages are fetched by this dashboard and rewritten, so sites that refuse to be framed still
          render.
        </p>
        <form
          className="mb-8"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim()) onSearch(text.trim());
          }}
        >
          <div className="relative flex items-center">
            <Search
              size={16}
              className="pointer-events-none absolute left-3 text-[var(--text-tertiary)]"
              aria-hidden
            />
            <input
              autoFocus
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="Type a search or address"
              aria-label="Start page search"
              className="h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-container-low)] pl-10 pr-4 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
        </form>

        {suggestions.length > 0 && (
          <ul className="mb-8 grid gap-1.5 sm:grid-cols-2">
            {suggestions.map((item) => (
              <li key={item.url}>
                <button
                  type="button"
                  onClick={() => onOpen(item.url, item.title)}
                  className="flex w-full items-center gap-2 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-left text-sm hover:bg-[var(--surface-container-high)]"
                >
                  <Globe size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-[var(--text-tertiary)]">
          <button type="button" onClick={onNewTab} className="underline hover:text-[var(--text-primary)]">
            New tab
          </button>
          <span aria-hidden>·</span>
          <span>Search: {searchHost}</span>
          <span aria-hidden>·</span>
          <a href="/usage" className="underline hover:text-[var(--text-primary)]">
            WorkDash
          </a>
        </div>
      </div>
    </div>
  );
}
