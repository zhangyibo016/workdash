'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { readSessionList, writeSessionList } from '@/lib/cache/hermesCache';

/**
 * Session list/search/CRUD state for the Hermes chat workspace.
 *
 * Owns only the sidebar-facing list lifecycle; the active-session state and
 * its reducer stay in useHermesChat. The active-session side effects of
 * rename/delete (reducer updates when the current session is affected) are
 * layered on by the facade.
 */
export function useHermesSessions({ runtime, cacheStore, profile }) {
  const [sessions, setSessions] = useState([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState(null);
  const [query, setQuery] = useState('');
  const [pinnedIds, setPinnedIds] = useState([]);
  const [searching, setSearching] = useState(false);

  const queryRef = useRef(query);
  const runtimeRef = useRef(runtime);
  const profileRef = useRef(profile);
  const pinnedIdsRef = useRef(pinnedIds);

  useEffect(() => {
    queryRef.current = query;
  }, [query]);

  // A profile switch swaps the runtime instance. Drop the previous profile's
  // list immediately so its sessions never flash under the new profile, and
  // let the in-flight guard below discard any late result from the old runtime.
  useEffect(() => {
    runtimeRef.current = runtime;
    profileRef.current = profile;
    setSessions([]);
    setSessionsLoading(true);
    setSessionsError(null);
    setPinnedIds([]);
    setSearching(false);
  }, [runtime, profile]);

  // 首屏立即渲染本地缓存的会话列表，不等 WS 连接 + 服务端拉取完成；
  // onConnected 之后的 refreshSessions 会用最新数据覆盖它。
  // 缓存命中时同时清掉 loading 态（stale-while-revalidate）：否则 loading
  // 要等线上拉取结束才复位，侧边栏会长期挂着加载提示。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cached = await readSessionList(cacheStore(), profile);
        if (cancelled || !cached?.sessions?.length) return;
        setSessions(cached.sessions);
        setSessionsError(null);
        setSessionsLoading(false);
      } catch {
        // 缓存读取失败就静默等线上列表
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cacheStore, profile]);

  const refreshPins = useCallback(async () => {
    const reqRuntime = runtime;
    const reqProfile = profile;
    const isCurrent = () =>
      runtimeRef.current === reqRuntime && profileRef.current === reqProfile;
    try {
      const response = await fetch(
        `/api/hermes/pins?profile=${encodeURIComponent(reqProfile)}`,
      );
      if (!response.ok) {
        throw new Error(`Failed to load pins (${response.status})`);
      }
      const data = await response.json();
      if (!isCurrent()) return;
      const ids = (data.pins || [])
        .map((pin) => pin.sessionId)
        .filter((id) => typeof id === 'string' && id);
      pinnedIdsRef.current = ids;
      setPinnedIds(ids);
    } catch (error) {
      // Pins are a preference: on failure keep whatever state we had rather
      // than blocking the session list.
      if (isCurrent()) console.warn('[hermes] failed to load pins', error);
    }
  }, [runtime, profile]);

  useEffect(() => {
    refreshPins();
  }, [refreshPins]);

  const refreshSessions = useCallback(
    async (search = queryRef.current) => {
      const reqRuntime = runtime;
      const reqProfile = profile;
      const isCurrent = () =>
        runtimeRef.current === reqRuntime && profileRef.current === reqProfile;
      const searching = Boolean(String(search || '').trim());
      // Local-first: cached session list renders immediately (never for search
      // results — those are always live).
      if (!searching) {
        const cached = await readSessionList(cacheStore(), reqProfile);
        if (isCurrent() && cached?.sessions?.length) {
          setSessions(cached.sessions);
          setSessionsError(null);
        }
      }
      if (!isCurrent()) return;
      setSessionsLoading(true);
      setSessionsError(null);
      try {
        if (searching) {
          const result = await runtime.sessions.search(String(search).trim());
          if (isCurrent()) {
            setSearching(true);
            // Search endpoint returns { results: [...] }; list returns
            // { sessions: [...] }. Never set a non-array (crashes .map).
            const found = Array.isArray(result)
              ? result
              : result?.results || result?.sessions || [];
            setSessions(found);
          }
        } else {
          // API 校验 limit<=100，一次要 200 条会被 422 整批拒绝。
          // 分两页各 100 拼起来；第二页失败不致命 —— 前 100 条照常显示。
          // 50 条的窗口在会话高速增长（每条云谷作业都新建一个会话）时
          // 会把几天前的对话挤出侧边栏，看起来就是「对话莫名消失」。
          const first = await runtime.sessions.list({
            limit: 100,
            order: 'recent',
          });
          let list = first.sessions || [];
          if (list.length >= 100) {
            try {
              const second = await runtime.sessions.list({
                limit: 100,
                offset: 100,
                order: 'recent',
              });
              const keyOf = (session) => session.id || session.session_id;
              const seen = new Set(list.map(keyOf));
              list = [
                ...list,
                ...(second.sessions || []).filter(
                  (session) => !seen.has(keyOf(session)),
                ),
              ];
            } catch {
              // 第二页拿不到就只显示前 100 条，不把列表整个打挂
            }
          }
          if (isCurrent()) {
            setSearching(false);
            setSessions(list);
            // Fire-and-forget：IDB 写入不挡切换关键路径
            // （handleConnected 会 await 本函数后再 resume 最近会话）。
            void writeSessionList(cacheStore(), list, reqProfile).catch(() => {});
          }
        }
      } catch (error) {
        if (isCurrent()) setSessionsError(error.message || String(error));
      } finally {
        if (isCurrent()) setSessionsLoading(false);
      }
    },
    [cacheStore, profile, runtime],
  );

  // 新会话的乐观插入：点击「新建对话」时立刻挂到列表顶部，不再等两页
  // 会话列表（约 330KB）往返完才出现在侧边栏。后台刷新会用服务端行覆盖它。
  const addSession = useCallback((session) => {
    const key = session?.id || session?.session_id;
    if (!key) return;
    setSessions((current) => [
      session,
      ...current.filter((row) => (row.id || row.session_id) !== key),
    ]);
  }, []);

  const renameSession = useCallback(
    async (sessionId, title) => {
      await runtime.sessions.rename(sessionId, title);
      await refreshSessions();
    },
    [refreshSessions, runtime],
  );

  const removeSession = useCallback(
    async (sessionId) => {
      await runtime.sessions.delete(sessionId);
      // Best-effort cleanup so deleted sessions don't leave stale pins.
      if (pinnedIdsRef.current.includes(sessionId)) {
        try {
          await fetch('/api/hermes/pins', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              profile: profileRef.current,
              sessionId,
              pinned: false,
            }),
          });
        } catch (error) {
          console.warn('[hermes] failed to unpin deleted session', error);
        }
        const next = pinnedIdsRef.current.filter((id) => id !== sessionId);
        pinnedIdsRef.current = next;
        setPinnedIds(next);
      }
      await refreshSessions();
    },
    [refreshSessions, runtime],
  );

  const togglePin = useCallback(async (sessionId) => {
    const current = pinnedIdsRef.current;
    const wasPinned = current.includes(sessionId);
    const next = wasPinned
      ? current.filter((id) => id !== sessionId)
      : [...current, sessionId];
    // Optimistic: the row flips immediately; revert if the server rejects.
    pinnedIdsRef.current = next;
    setPinnedIds(next);
    try {
      const response = await fetch('/api/hermes/pins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile: profileRef.current,
          sessionId,
          pinned: !wasPinned,
        }),
      });
      if (!response.ok) {
        throw new Error(
          `Failed to ${wasPinned ? 'unpin' : 'pin'} (${response.status})`,
        );
      }
    } catch (error) {
      pinnedIdsRef.current = current;
      setPinnedIds(current);
      console.warn('[hermes] pin toggle failed', error);
    }
  }, []);

  return {
    sessions,
    sessionsLoading,
    sessionsError,
    query,
    setQuery,
    refreshSessions,
    addSession,
    renameSession,
    removeSession,
    pinnedIds,
    togglePin,
    searching,
  };
}
