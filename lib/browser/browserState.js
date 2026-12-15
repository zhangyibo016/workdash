/**
 * lib/browser/browserState.js — tab / bookmark / recents state for /browser.
 *
 * Pure and dependency-free: it takes a state object and returns the next one,
 * so the whole browsing model is testable without a DOM, the same way
 * `lib/hermes/panelState.js` keeps chat layout state out of the component.
 * Persisted by the client in localStorage under `personaldash.browser.*`.
 */

const HISTORY_LIMIT = 50;
const RECENTS_LIMIT = 40;
const MAX_TABS = 12;

/**
 * One key for the whole browsing state. Splitting tabs/bookmarks/recents into
 * three keys means three chances to write a torn state, and nothing reads them
 * independently.
 */
export const STORAGE_KEY = 'personaldash.browser.state';
/** Browsing session id: which cookie jar the proxy should use. Per dashboard tab. */
export const SESSION_STORAGE_KEY = 'personaldash.browser.session';
/** Non-shareable UI settings that are not "where was I": sandbox flag. */
export const SETTINGS_STORAGE_KEY = 'personaldash.browser.settings';

/** The internal empty tab: a start page, not a proxied document. */
export const BLANK_URL = '';

let counter = 0;
function nextId() {
  counter += 1;
  return `tab-${Date.now().toString(36)}-${counter}`;
}

function clampIndex(value, length) {
  if (!Number.isInteger(value)) return 0;
  if (value < 0) return 0;
  if (value > length - 1) return Math.max(0, length - 1);
  return value;
}

function normalizeUrl(value) {
  const text = String(value ?? '').trim();
  // Anything that is not absolute stays put: the toolbar normalises it before
  // it reaches here. A `javascript:` URL smuggled through storage would run in
  // the frame, so it is dropped outright.
  if (!text || /^javascript:/i.test(text)) return BLANK_URL;
  return text.slice(0, 4096);
}

function normalizeTitle(value, fallback) {
  const text = String(value ?? '').trim();
  return text ? text.slice(0, 120) : fallback;
}

export function createTab(url = BLANK_URL, title = 'New Tab') {
  return {
    id: nextId(),
    url: normalizeUrl(url),
    title: normalizeTitle(title, 'New Tab'),
    // `proxy` fetches through /api/browser; `direct` iframes the origin itself.
    mode: 'proxy',
    history: url ? [normalizeUrl(url)] : [],
    historyIndex: url ? 0 : -1,
  };
}

export function defaultState() {
  const tab = createTab();
  return {
    tabs: [tab],
    activeTabId: tab.id,
    bookmarks: [],
    recents: [],
  };
}

/**
 * Validate anything read back from localStorage. Storage is user-editable and
 * survives app changes, so a bad shape must degrade to defaults instead of
 * throwing inside the component's first render.
 */
export function normalizeState(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const fallback = defaultState();

  const tabs = Array.isArray(value.tabs)
    ? value.tabs
        .filter((tab) => tab && typeof tab === 'object')
        .slice(0, MAX_TABS)
        .map((tab) => {
          const history = Array.isArray(tab.history)
            ? tab.history.map(normalizeUrl).filter(Boolean).slice(0, HISTORY_LIMIT)
            : [];
          const url = normalizeUrl(tab.url) || history.at(-1) || BLANK_URL;
          const resolvedHistory = history.length ? history : url ? [url] : [];
          return {
            id: typeof tab.id === 'string' && tab.id ? tab.id : nextId(),
            url,
            title: normalizeTitle(tab.title, url ? hostOf(url) : 'New Tab'),
            mode: tab.mode === 'direct' ? 'direct' : 'proxy',
            history: resolvedHistory,
            historyIndex: resolvedHistory.length
              ? clampIndex(
                  Number.isInteger(tab.historyIndex)
                    ? tab.historyIndex
                    : resolvedHistory.length - 1,
                  resolvedHistory.length,
                )
              : -1,
          };
        })
    : [];

  if (tabs.length === 0) return { ...fallback };

  const activeTabId = tabs.some((tab) => tab.id === value.activeTabId)
    ? value.activeTabId
    : tabs[0].id;

  return {
    tabs,
    activeTabId,
    bookmarks: normalizeBookmarks(value.bookmarks),
    recents: normalizeRecents(value.recents),
  };
}

/** Show `example.com` rather than a 90-char URL in a tab title. */
export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return String(url || '').slice(0, 60) || 'New Tab';
  }
}

export function normalizeBookmarks(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const url = normalizeUrl(item.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      id: typeof item.id === 'string' && item.id ? item.id : `bm-${out.length}`,
      url,
      title: normalizeTitle(item.title, hostOf(url)),
    });
    if (out.length >= 40) break;
  }
  return out;
}

export function normalizeRecents(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const url = normalizeUrl(item.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      url,
      title: normalizeTitle(item.title, hostOf(url)),
      visitedAt: Number.isFinite(item.visitedAt) ? item.visitedAt : Date.now(),
    });
    if (out.length >= RECENTS_LIMIT) break;
  }
  return out;
}

export function activeTab(state) {
  return state.tabs.find((tab) => tab.id === state.activeTabId) || state.tabs[0];
}

export function openTab(state, url = BLANK_URL, { activate = true } = {}) {
  if (state.tabs.length >= MAX_TABS) {
    // Refuse rather than silently dropping the oldest: a closed tab with an
    // unfilled form is worse than a denied new tab.
    return state;
  }
  const tab = createTab(url, url ? hostOf(url) : 'New Tab');
  return {
    ...state,
    tabs: [...state.tabs, tab],
    activeTabId: activate ? tab.id : state.activeTabId,
  };
}

/**
 * More than `limit` new-tab requests inside `windowMs` is a script, not a user:
 * one click produces one request. Exported because the toolbar asks it *before*
 * updating state (it needs to say something), and `requestNewTab` asks it again
 * while deciding.
 */
export function isTabBurst(recent, now = Date.now(), { windowMs = 2000, limit = 4 } = {}) {
  const inside = (Array.isArray(recent) ? recent : []).filter((t) => typeof t === 'number' && now - t < windowMs);
  return inside.length >= limit;
}

/**
 * One page asking for a new tab (`target="_blank"`, `window.open`, a popup ad).
 *
 * Returns `{ state, reason, recent }` instead of a bare state because the client
 * has to distinguish three outcomes it handles differently: `reused` (a tab with
 * that URL already exists — the loop case below), `burst` (rate-limited) and
 * `limit` (MAX_TABS reached — the client decides whether to open in the current
 * tab).
 *
 * The burst guard exists because the loop is real: page scripts that get `null`
 * back from `window.open` conclude the popup was blocked and retry on a timer.
 * Each retry used to add a tab, so one link became twelve.
 */
export function requestNewTab(state, target, { now = Date.now(), recent = [], windowMs = 2000, limit = 4 } = {}) {
  const inside = (Array.isArray(recent) ? recent : []).filter((t) => typeof t === 'number' && now - t < windowMs);
  const existing = state.tabs.find((tab) => currentUrl(tab) === target);
  if (existing) {
    return { state: { ...state, activeTabId: existing.id }, reason: 'reused', recent: inside };
  }
  if (isTabBurst(inside, now, { windowMs, limit })) {
    return { state, reason: 'burst', recent: inside };
  }
  const next = openTab(state, target);
  if (next === state) return { state, reason: 'limit', recent: [...inside, now] };
  return { state: next, reason: 'opened', recent: [...inside, now] };
}

export function closeTab(state, tabId) {
  const index = state.tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1) return state;
  if (state.tabs.length === 1) {
    // Never leave the page without a tab: reset to a blank one instead.
    const tab = createTab();
    return { ...state, tabs: [tab], activeTabId: tab.id };
  }
  const tabs = state.tabs.filter((tab) => tab.id !== tabId);
  let activeTabId = state.activeTabId;
  if (activeTabId === tabId) {
    const next = tabs[Math.min(index, tabs.length - 1)];
    activeTabId = next.id;
  }
  return { ...state, tabs, activeTabId };
}

export function activateTab(state, tabId) {
  if (!state.tabs.some((tab) => tab.id === tabId)) return state;
  return { ...state, activeTabId: tabId };
}

export function setTabMode(state, tabId, mode) {
  const next = mode === 'direct' ? 'direct' : 'proxy';
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.id === tabId ? { ...tab, mode: next } : tab)),
  };
}

/**
 * Commit a navigation. The history stack is truncated at the current index, so
 * navigating after pressing Back branches forward-free, exactly like a real
 * browser session.
 */
export function commitNavigation(state, tabId, url, title) {
  const target = normalizeUrl(url);
  if (!target) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) => {
      if (tab.id !== tabId) return tab;
      const base = tab.history.slice(0, Math.max(0, tab.historyIndex + 1));
      if (base.at(-1) === target) {
        return { ...tab, url: target, title: normalizeTitle(title, tab.title) };
      }
      const history = [...base, target].slice(-HISTORY_LIMIT);
      return {
        ...tab,
        url: target,
        title: normalizeTitle(title, hostOf(target)),
        history,
        historyIndex: history.length - 1,
      };
    }),
    recents: pushRecent(state.recents, target, title),
  };
}

function pushRecent(recents, url, title) {
  if (!url) return recents;
  const rest = recents.filter((item) => item.url !== url);
  return [{ url, title: normalizeTitle(title, hostOf(url)), visitedAt: Date.now() }, ...rest].slice(
    0,
    RECENTS_LIMIT,
  );
}

export function recordVisit(state, url, title) {
  const target = normalizeUrl(url);
  if (!target) return state;
  return { ...state, recents: pushRecent(state.recents, target, title) };
}

export function goBack(state, tabId) {
  return move(state, tabId, -1);
}

export function goForward(state, tabId) {
  return move(state, tabId, 1);
}

export function canGoBack(tab) {
  if (!tab) return false;
  // -1 means "showing something that is not in the stack" (the start page after
  // the home button); Back then returns to the most recent real page.
  if (tab.historyIndex === -1) return tab.history.length > 0;
  return tab.historyIndex > 0;
}

export function canGoForward(tab) {
  if (!tab) return false;
  if (tab.historyIndex === -1) return false;
  return tab.historyIndex < tab.history.length - 1;
}

/**
 * Show the start page in this tab without destroying its history, so Back still
 * works. `historyIndex = -1` is the "not on the stack" state `move` understands.
 */
export function goHome(state, tabId) {
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      tab.id === tabId ? { ...tab, url: BLANK_URL, title: 'New Tab', historyIndex: -1 } : tab,
    ),
  };
}

function move(state, tabId, delta) {
  return {
    ...state,
    tabs: state.tabs.map((tab) => {
      if (tab.id !== tabId) return tab;
      if (!tab.history.length) return tab;
      const from = tab.historyIndex === -1 ? tab.history.length : tab.historyIndex;
      const next = from + delta;
      if (next < 0 || next > tab.history.length - 1) return tab;
      return { ...tab, historyIndex: next, url: tab.history[next] };
    }),
  };
}

export function currentUrl(tab) {
  if (!tab) return BLANK_URL;
  if (tab.historyIndex >= 0 && tab.history[tab.historyIndex]) return tab.history[tab.historyIndex];
  return tab.url;
}

export function toggleBookmark(state, tab) {
  const url = currentUrl(tab);
  if (!url) return state;
  const existing = state.bookmarks.find((item) => item.url === url);
  if (existing) {
    return { ...state, bookmarks: state.bookmarks.filter((item) => item.url !== url) };
  }
  return {
    ...state,
    bookmarks: normalizeBookmarks([
      { id: `bm-${Date.now().toString(36)}`, url, title: tab.title || hostOf(url) },
      ...state.bookmarks,
    ]),
  };
}

export function isBookmarked(state, url) {
  return Boolean(url && state.bookmarks.some((item) => item.url === url));
}

export function removeBookmark(state, id) {
  return { ...state, bookmarks: state.bookmarks.filter((item) => item.id !== id) };
}

export { HISTORY_LIMIT, MAX_TABS, RECENTS_LIMIT };

/** UI settings that are not "where was I browsing". */
export const DEFAULT_SETTINGS = {
  // Measured against the live container: without `allow-same-origin` the frame
  // gets an opaque origin and `localStorage` throws SecurityError on first touch,
  // so any site that touches storage at boot renders a blank pane. Default to
  // working; the shield button opts into isolation.
  //
  // What compatible mode costs: the proxied document shares this origin, so it
  // can read `personaldash.*` storage and call the dashboard's own APIs. The
  // dashboard has no authentication, so those APIs are already reachable from
  // anywhere that can reach the port — but this widens it to any site you browse
  // while the dashboard is open. Flip the shield on when browsing unknown sites.
  allowSameOrigin: true,
  bookmarksBar: true,
  // 出网代理地址。带账号密码的那种不落本地存储（见 safeStoredEgress）：兼容模式下
  // 被代理的页面和这个看板同源，它读得到这里，而服务端本来就一直替这个会话记着地址，
  // 所以刷新之后代理照样生效，不需要把密码存在浏览器里。
  egressProxy: '',
};

/** 能安全写进 localStorage 的代理地址：http(s)、无凭据、不超长。 */
export function safeStoredEgress(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.length > 512) return '';
  try {
    const url = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value) ? value : `http://${value}`);
    // Scheme is part of "safe to re-send": a stored SOCKS address would be pushed
    // at the server on every tab-strip load and refused every time.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.username || url.password ? '' : value;
  } catch {
    return '';
  }
}

export function normalizeSettings(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    // Explicit `false` is the only thing that opts out, because the default is
    // the compatible mode: a stored `undefined` from an older shape must not
    // silently drop someone back into the sandbox that blanks out real sites.
    allowSameOrigin: value.allowSameOrigin === false ? false : DEFAULT_SETTINGS.allowSameOrigin,
    bookmarksBar:
      typeof value.bookmarksBar === 'boolean'
        ? value.bookmarksBar
        : DEFAULT_SETTINGS.bookmarksBar,
    // In memory a credential-bearing address is kept as typed — the panel needs it
    // to show what is live. What must not be *stored* is decided in `saveSettings`.
    egressProxy:
      typeof value.egressProxy === 'string'
        ? value.egressProxy.trim().slice(0, 512)
        : DEFAULT_SETTINGS.egressProxy,
  };
}

/** `iframe` sandbox attribute from the settings. */
export function sandboxFor(settings) {
  // No `allow-top-navigation`: a proxied page must not be able to drag the
  // dashboard itself somewhere. `allow-popups-to-escape-sandbox` lets a site open
  // a real tab (the escape hatch people expect) without granting the *frame*.
  const flags = [
    'allow-scripts',
    'allow-forms',
    'allow-modals',
    'allow-popups',
    'allow-popups-to-escape-sandbox',
    'allow-pointer-lock',
    'allow-downloads',
  ];
  if (normalizeSettings(settings).allowSameOrigin) flags.push('allow-same-origin');
  return flags.join(' ');
}

/**
 * Browsing session id: the cookie-jar key the proxy addresses. Per dashboard
 * tab (sessionStorage, so a reload keeps the jar and a new tab gets a fresh
 * one) and opaque, so it cannot be guessed from another tab.
 */
export function createSessionId() {
  const bytes = new Uint8Array(9);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (byte) => byte.toString(36).padStart(2, '0')).join('').slice(0, 24);
}

export function loadSessionId() {
  if (typeof window === 'undefined') return ANON_PLACEHOLDER;
  try {
    const stored = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (stored && /^[A-Za-z0-9_-]{1,40}$/.test(stored)) return stored;
    const created = createSessionId();
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, created);
    return created;
  } catch {
    // Private mode: fall back to the shared jar rather than losing cookies.
    return ANON_PLACEHOLDER;
  }
}

const ANON_PLACEHOLDER = 'shared';

/** Read the persisted browsing state; corrupt or absent storage means defaults. */
export function loadState() {
  if (typeof window === 'undefined') return defaultState();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    return normalizeState(JSON.parse(raw));
  } catch {
    return defaultState();
  }
}

/** Normalise on the way out too, so nothing malformed can accumulate. */
export function saveState(state) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalizeState(state)));
  } catch {
    // quota / private mode — the page still works, it just will not restore
  }
}

export function loadSettings() {
  if (typeof window === 'undefined') return { ...DEFAULT_SETTINGS };
  try {
    return normalizeSettings(JSON.parse(window.localStorage.getItem(SETTINGS_STORAGE_KEY)));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  if (typeof window === 'undefined') return;
  try {
    const normalized = normalizeSettings(settings);
    // The egress address is the one preference a site could read out of here and
    // use: it may carry the proxy's credentials. So it is filtered on the way out,
    // while the session keeps working — the server remembers the address for as
    // long as the browsing session does, and a reload re-reads that.
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...normalized, egressProxy: safeStoredEgress(normalized.egressProxy) }),
    );
  } catch {
    /* ignore */
  }
}
