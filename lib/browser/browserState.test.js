import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BLANK_URL,
  HISTORY_LIMIT,
  MAX_TABS,
  RECENTS_LIMIT,
  activateTab,
  canGoBack,
  canGoForward,
  closeTab,
  commitNavigation,
  createSessionId,
  createTab,
  currentUrl,
  defaultState,
  goBack,
  goForward,
  hostOf,
  isBookmarked,
  isTabBurst,
  normalizeBookmarks,
  normalizeRecents,
  normalizeSettings,
  normalizeState,
  openTab,
  recordVisit,
  removeBookmark,
  requestNewTab,
  safeStoredEgress,
  sandboxFor,
  saveSettings,
  setTabMode,
  toggleBookmark,
} from './browserState.js';

test('createTab: 有 URL 的标签自带一条历史，空白标签没有', () => {
  const withUrl = createTab('https://example.com/', 'Example');
  assert.deepEqual(withUrl.history, ['https://example.com/']);
  assert.equal(withUrl.historyIndex, 0);
  assert.equal(withUrl.mode, 'proxy');

  const blank = createTab();
  assert.equal(blank.url, BLANK_URL);
  assert.deepEqual(blank.history, []);
  assert.equal(blank.historyIndex, -1);
});

test('normalizeState: 空/坏输入退回默认值而不是抛', () => {
  for (const raw of [undefined, null, 'x', 42, {}, { tabs: 'no' }]) {
    const state = normalizeState(raw);
    assert.equal(state.tabs.length, 1);
    assert.equal(state.tabs[0].url, BLANK_URL);
    assert.ok(state.tabs.some((t) => t.id === state.activeTabId));
  }
});

test('normalizeState: 丢弃 javascript: 与超长 URL，补齐标题', () => {
  const state = normalizeState({
    tabs: [
      { id: 'a', url: 'javascript:alert(1)', history: ['javascript:alert(1)'], historyIndex: 0 },
      { id: 'b', url: `https://example.com/${'x'.repeat(5000)}` },
    ],
    activeTabId: 'a',
  });
  assert.equal(state.tabs[0].url, BLANK_URL);
  assert.deepEqual(state.tabs[0].history, []);
  assert.equal(state.tabs[0].historyIndex, -1);
  assert.ok(state.tabs[1].url.length <= 4096);
  assert.equal(state.tabs[1].title, 'example.com');
});

test('normalizeState: activeTabId 指向不存在的标签时落到第一个', () => {
  const state = normalizeState({
    tabs: [{ id: 'a', url: 'https://a.example/' }, { id: 'b', url: 'https://b.example/' }],
    activeTabId: 'ghost',
  });
  assert.equal(state.activeTabId, 'a');
});

test('normalizeState: historyIndex 越界被夹回，mode 只认 proxy/direct', () => {
  const state = normalizeState({
    tabs: [
      { id: 'a', url: 'https://a.example/', history: ['https://a.example/'], historyIndex: 9 },
      { id: 'b', url: 'https://b.example/', mode: 'sandbox' },
    ],
    activeTabId: 'a',
  });
  assert.equal(state.tabs[0].historyIndex, 0);
  assert.equal(state.tabs[1].mode, 'proxy');
});

test('normalizeState: 标签数量上限 MAX_TABS', () => {
  const many = { tabs: Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, url: 'https://a.example/' })), activeTabId: 't0' };
  assert.equal(normalizeState(many).tabs.length, MAX_TABS);
});

test('openTab/closeTab/activateTab 基本流转', () => {
  let state = defaultState();
  state = openTab(state, 'https://example.com/');
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, state.tabs[1].id);
  assert.equal(currentUrl(state.tabs[1]), 'https://example.com/');

  state = activateTab(state, state.tabs[0].id);
  assert.equal(state.activeTabId, state.tabs[0].id);

  state = activateTab(state, 'ghost');
  assert.equal(state.activeTabId, state.tabs[0].id, '不存在的 id 不应改变激活标签');

  // 关掉激活的标签，激活应落在同位置的邻居上。
  const closing = state.tabs[1].id;
  state = activateTab(openTab(state, 'https://c.example/'), closing);
  const after = closeTab(state, closing);
  assert.equal(after.tabs.length, 2);
  assert.notEqual(after.activeTabId, closing);
});

test('openTab: 达到上限时拒绝而不是挤掉旧标签', () => {
  let state = defaultState();
  for (let i = 0; i < MAX_TABS; i += 1) state = openTab(state, `https://e${i}.example/`);
  assert.equal(state.tabs.length, MAX_TABS);
  const same = openTab(state, 'https://overflow.example/');
  assert.equal(same.tabs.length, MAX_TABS);
  assert.ok(!same.tabs.some((t) => t.url === 'https://overflow.example/'));
});

test('closeTab: 关到最后一个时重置为空白标签，页面不会没有标签', () => {
  let state = defaultState();
  state = openTab(state, 'https://example.com/');
  state = closeTab(state, state.tabs[0].id);
  state = closeTab(state, state.tabs[0].id);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].url, BLANK_URL);
  assert.equal(currentUrl(state.tabs[0]), BLANK_URL);
});

test('commitNavigation: 后退后再前进会截断前向历史（真实浏览器语义）', () => {
  let state = defaultState();
  const id = state.activeTabId;
  state = commitNavigation(state, id, 'https://a.example/');
  state = commitNavigation(state, id, 'https://b.example/');
  state = commitNavigation(state, id, 'https://c.example/');
  state = goBack(state, id);
  state = goBack(state, id);
  assert.equal(currentUrl(state.tabs[0]), 'https://a.example/');
  state = commitNavigation(state, id, 'https://d.example/');
  const tab = state.tabs[0];
  assert.deepEqual(tab.history, ['https://a.example/', 'https://d.example/']);
  assert.equal(tab.historyIndex, 1);
  assert.equal(canGoForward(tab), false);
});

test('goBack/goForward 在两端不动作，canGo* 与之一致', () => {
  let state = defaultState();
  const id = state.activeTabId;
  state = commitNavigation(state, id, 'https://a.example/');
  state = commitNavigation(state, id, 'https://b.example/');
  let tab = state.tabs[0];
  assert.equal(canGoBack(tab), true);
  assert.equal(canGoForward(tab), false);
  state = goForward(state, id);
  assert.equal(currentUrl(state.tabs[0]), 'https://b.example/', '到头了不该动');
  state = goBack(goBack(state, id), id);
  assert.equal(currentUrl(state.tabs[0]), 'https://a.example/');
  state = goBack(state, id);
  assert.equal(currentUrl(state.tabs[0]), 'https://a.example/', '到底了不该动');
  tab = state.tabs[0];
  assert.equal(canGoBack(tab), false);
  assert.equal(canGoForward(tab), true);
});

test('commitNavigation: 同址刷新不重复压栈', () => {
  let state = defaultState();
  const id = state.activeTabId;
  state = commitNavigation(state, id, 'https://a.example/');
  state = commitNavigation(state, id, 'https://a.example/');
  assert.equal(state.tabs[0].history.length, 1);
});

test('commitNavigation: 历史条数封顶 HISTORY_LIMIT', () => {
  let state = defaultState();
  const id = state.activeTabId;
  for (let i = 0; i < HISTORY_LIMIT + 10; i += 1) {
    state = commitNavigation(state, id, `https://a.example/${i}`);
  }
  assert.equal(state.tabs[0].history.length, HISTORY_LIMIT);
  assert.equal(state.tabs[0].historyIndex, HISTORY_LIMIT - 1);
});

test('commitNavigation: 空白目标不入历史，避免栈里出现空串', () => {
  let state = defaultState();
  const id = state.activeTabId;
  state = commitNavigation(state, id, 'https://a.example/');
  const next = commitNavigation(state, id, '');
  assert.deepEqual(next.tabs[0].history, ['https://a.example/']);
});

test('recents: 去重置顶、限量', () => {
  let state = defaultState();
  for (const url of ['https://a.example/', 'https://b.example/', 'https://a.example/']) {
    state = recordVisit(state, url, 'A');
  }
  assert.equal(state.recents.length, 2);
  assert.equal(state.recents[0].url, 'https://a.example/');

  let many = defaultState();
  for (let i = 0; i < RECENTS_LIMIT + 5; i += 1) many = recordVisit(many, `https://e${i}.example/`);
  assert.equal(many.recents.length, RECENTS_LIMIT);
});

test('bookmarks: 切换两次等于删除，删除按 id', () => {
  let state = defaultState();
  const tab = { ...createTab('https://example.com/', 'Example'), id: 't' };
  assert.equal(isBookmarked(state, 'https://example.com/'), false);
  state = toggleBookmark(state, tab);
  assert.equal(state.bookmarks.length, 1);
  assert.equal(isBookmarked(state, 'https://example.com/'), true);
  const id = state.bookmarks[0].id;
  state = removeBookmark(state, id);
  assert.equal(state.bookmarks.length, 0);
  // 空白标签没有可收藏的地址。
  assert.equal(toggleBookmark(state, createTab()).bookmarks.length, 0);
});

test('normalizeBookmarks/normalizeRecents: 去重、脏条目剔除', () => {
  const bookmarks = normalizeBookmarks([
    { url: 'https://a.example/', title: 'A' },
    null,
    { url: 'https://a.example/' },
    { title: 'no url' },
    { url: 'javascript:alert(1)' },
  ]);
  assert.equal(bookmarks.length, 1);
  assert.equal(bookmarks[0].title, 'A');
  assert.equal(normalizeBookmarks('x').length, 0);
  assert.equal(normalizeRecents(undefined).length, 0);
  const recents = normalizeRecents([{ url: 'https://a.example/', visitedAt: 'nope' }]);
  assert.ok(Number.isFinite(recents[0].visitedAt));
});

test('setTabMode: 只接受 proxy/direct，且只改指定标签', () => {
  let state = defaultState();
  state = openTab(state, 'https://b.example/');
  const [first, second] = state.tabs;
  const next = setTabMode(state, second.id, 'direct');
  assert.equal(next.tabs.find((t) => t.id === second.id).mode, 'direct');
  assert.equal(next.tabs.find((t) => t.id === first.id).mode, 'proxy', '其它标签不应被连带修改');
  assert.equal(setTabMode(next, first.id, 'bogus').tabs.find((t) => t.id === first.id).mode, 'proxy');
});

test('hostOf: 取主机名，坏输入截断而不是抛', () => {
  assert.equal(hostOf('https://a.example.com/x'), 'a.example.com');
  assert.equal(hostOf(''), 'New Tab');
  assert.equal(hostOf('not a url').length <= 60, true);
});

test('recordVisit: 空白地址不记录', () => {
  const state = recordVisit(defaultState(), '', 'x');
  assert.equal(state.recents.length, 0);
});

test('normalizeSettings: 默认是兼容模式，bookmarksBar 默认开', () => {
  assert.deepEqual(normalizeSettings(undefined), {
    allowSameOrigin: true,
    bookmarksBar: true,
    egressProxy: '',
  });
  assert.deepEqual(normalizeSettings({ allowSameOrigin: 'no', bookmarksBar: 0 }), {
    allowSameOrigin: true,
    bookmarksBar: true,
    egressProxy: '',
  });
  // 关掉必须是显式的 false，字符串不算。
  assert.equal(normalizeSettings({ allowSameOrigin: false }).allowSameOrigin, false);
  assert.equal(normalizeSettings({ bookmarksBar: false }).bookmarksBar, false);
});

test('normalizeSettings: 代理地址留在内存里（面板要显示现在生效的那条）', () => {
  assert.equal(
    normalizeSettings({ egressProxy: '  http://host.docker.internal:7890  ' }).egressProxy,
    'http://host.docker.internal:7890',
  );
  // 带凭据的也一样留着 —— 过滤只发生在写本地存储那一刻（见下一条）。
  assert.match(
    normalizeSettings({ egressProxy: 'http://u:p@192.0.2.5:1' }).egressProxy,
    /u:p@/,
  );
  assert.equal(normalizeSettings({ egressProxy: 42 }).egressProxy, '');
});

test('safeStoredEgress: 只有不带凭据的地址才配进 localStorage', () => {
  assert.equal(safeStoredEgress('http://host.docker.internal:7890'), 'http://host.docker.internal:7890');
  // 兼容模式下被代理的页面和这个看板同源，它读得到 localStorage —— 密码不能留在那儿。
  assert.equal(safeStoredEgress('http://user:pass@192.0.2.5:7890'), '');
  assert.equal(safeStoredEgress('socks5://192.0.2.5:1080'), '');
  assert.equal(safeStoredEgress(''), '');
  assert.equal(safeStoredEgress(undefined), '');
  assert.equal(safeStoredEgress({ proxy: 'http://x:1' }), '');
  assert.equal(safeStoredEgress(`http://${'a'.repeat(600)}`), '');
});

test('saveSettings: 落盘的那份被去掉凭据，内存里的那份还是完整的', () => {
  const store = new Map();
  const previous = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
  };
  try {
    saveSettings({ allowSameOrigin: true, bookmarksBar: true, egressProxy: 'http://u:p@192.0.2.5:1' });
    const written = JSON.parse([...store.values()][0]);
    assert.equal(written.egressProxy, '');
    assert.ok(![...store.values()][0].includes('u:p'), '密码不该出现在本地存储里');
    saveSettings({ egressProxy: 'http://127.0.0.1:7890' });
    assert.equal(JSON.parse([...store.values()][0]).egressProxy, 'http://127.0.0.1:7890');
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test('sandboxFor: 默认含 allow-same-origin（否则站点读 storage 就白屏）', () => {
  const on = sandboxFor({});
  assert.ok(on.includes('allow-scripts'), on);
  assert.ok(on.includes('allow-forms'), on);
  assert.ok(on.includes('allow-same-origin'), on);
  assert.ok(!on.includes('allow-top-navigation'), on);
  assert.equal(sandboxFor({ allowSameOrigin: false }).includes('allow-same-origin'), false);
});

test('createSessionId: 路径安全、够长、每次不同', () => {
  const a = createSessionId();
  const b = createSessionId();
  assert.match(a, /^[A-Za-z0-9_-]{1,40}$/);
  assert.ok(a.length >= 8, a);
  assert.notEqual(a, b);
});

test('isTabBurst: 只看时间戳，工具栏因此能在改状态之前就把话说出口', () => {
  const NOW = 2_000_000;
  assert.equal(isTabBurst([], NOW), false);
  assert.equal(isTabBurst([NOW - 100, NOW - 200, NOW - 300], NOW), false, '3 次还算正常点击');
  assert.equal(isTabBurst([NOW - 100, NOW - 200, NOW - 300, NOW - 400], NOW), true, '第 5 次要拦');
  // 窗口外的时间戳不该继续算账：拦截不能变成永久禁用。
  assert.equal(isTabBurst([NOW - 9000, NOW - 9100, NOW - 9200, NOW - 9300, NOW - 9400], NOW), false);
  assert.equal(isTabBurst(undefined, NOW), false, '没有记录时不能抛');
});

test('requestNewTab: 同址复用、突发拦截、上限退回，三种结果分得清', () => {
  const NOW = 1_000_000;
  let state = openTab(defaultState(), 'https://movie.example/1');
  const before = state.tabs.length;

  // 已经有一页正好是这个地址：切过去，不再多开一张（B 站循环开同一条时的表现）。
  const reused = requestNewTab(state, 'https://movie.example/1', { now: NOW, recent: [] });
  assert.equal(reused.reason, 'reused');
  assert.equal(reused.state.tabs.length, before, '复用不该增加标签');
  assert.equal(reused.state.activeTabId, reused.state.tabs.find((t) => currentUrl(t) === 'https://movie.example/1').id);

  // 2 秒内第 5 次要新标签：判定为脚本循环，当前页不动。
  const stamps = [NOW - 100, NOW - 200, NOW - 300, NOW - 400];
  const burst = requestNewTab(state, 'https://ad.example/x', { now: NOW, recent: stamps });
  assert.equal(burst.reason, 'burst');
  assert.equal(burst.state, state, '突发时状态必须原样返回');

  // 时间戳过期后，正常点击照开不误（拦截不能变成永久禁用）。
  const stale = requestNewTab(state, 'https://ad.example/y', { now: NOW, recent: [NOW - 9000, NOW - 8000] });
  assert.equal(stale.reason, 'opened');
  assert.equal(stale.state.tabs.length, before + 1);

  // 新开的地址要计入突发窗口。
  assert.equal(stale.recent.length, 1);
  const many = requestNewTab(state, 'https://ad.example/z', { now: NOW, recent: [NOW - 1, NOW - 2, NOW - 3, NOW - 4] });
  assert.equal(many.reason, 'burst');

  // 到 MAX_TABS：交给调用方决定（工具栏选择在当前页打开），这里只报上限。
  let full = defaultState();
  for (let i = 0; i < MAX_TABS; i += 1) full = openTab(full, `https://full.example/${i}`);
  assert.equal(full.tabs.length, MAX_TABS);
  const capped = requestNewTab(full, 'https://full.example/next', { now: NOW, recent: [] });
  assert.equal(capped.reason, 'limit');
  assert.equal(capped.state, full);
});
