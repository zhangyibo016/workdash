'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { acquireHermesRuntime } from '@/lib/agents/runtimePool';
import { chatReducer, createInitialChatState } from '@/lib/hermes/chatReducer';
import { prepareAttachments, stageChatFile } from '@/lib/hermes/attachments';
import { requestFileRollback } from '@/lib/hermes/rollbackFiles';
import { reconcileTranscript } from '@/lib/hermes/transcriptSync';
import { resolveResumeTarget } from '@/lib/hermes/resumeTarget';
import {
  loadDraft,
  loadPanelState,
  saveDraft,
  savePanelState,
} from '@/lib/hermes/panelState';
import { getLocalStore } from '@/lib/cache/localStore';
import { readTranscript, writeTranscript } from '@/lib/cache/hermesCache';
import { markSync } from '@/lib/cache/diagnostics';
import { useHermesConnection } from './useHermesConnection';
import { useHermesSessions } from './useHermesSessions';
import { useHermesProfiles } from './useHermesProfiles';
import { useHermesModels } from './useHermesModels';

/** Flatten REST/RPC content (string | parts[]) into plain text for matching. */
function historyContent(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.text) return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (value && typeof value === 'object' && typeof value.text === 'string') {
    return value.text;
  }
  return '';
}

/** Normalize an ISO string or epoch (s/ms) to epoch seconds; null when unusable. */
function epochSeconds(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value / 1000 : value;
  }
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms / 1000 : null;
}

const SKIP_REASON_TEXT = {
  changed_after_turn: '之后被改动',
  recreated_after_turn: '之后被重新创建',
  missing_after_turn: '之后被删除',
  cannot_verify_current: '当前内容无法校验',
  no_post_hash: '缺少写入后校验值',
  unknown_post_state: '工具状态未知',
  no_text_snapshot: '文件过大/未快照',
  snapshot_too_large: '文件过大/未快照',
  snapshot_unreadable: '快照不可读',
  binary_file: '二进制文件',
  no_net_change: '无实际改动',
  too_large: '文件过大/未快照',
  not_a_regular_file: '不是普通文件',
  read_error: '读取失败',
};

/**
 * Turn a workdash-file-rollback restore receipt into composer feedback.
 * Returns null when the turn touched no files.
 */
function fileRestoreFeedback(result) {
  const counts = result?.counts || {};
  const restored = Number(counts.restored || 0);
  const deleted = Number(counts.deleted || 0);
  const skipped = Number(counts.skipped || 0);
  const errors = Number(counts.errors || 0);
  const changed = restored + deleted;
  const reasons = new Map();
  for (const item of result?.skipped || []) {
    const key = item?.reason || 'skipped';
    reasons.set(key, (reasons.get(key) || 0) + 1);
  }
  const reasonText = [...reasons.entries()]
    .map(([key, count]) => `${SKIP_REASON_TEXT[key] || key}×${count}`)
    .join('，');
  if (errors > 0) {
    return {
      level: 'error',
      text: `消息已回滚，但文件恢复出错 ${errors} 个（${reasonText || '见日志'}）`,
    };
  }
  if (skipped > 0) {
    return {
      level: 'warn',
      text: `消息已回滚；已恢复 ${changed} 个文件，跳过 ${skipped} 个（${reasonText || '未快照'}）`,
    };
  }
  if (changed > 0) {
    return { level: 'info', text: `消息已回滚，并恢复了 ${changed} 个 AI 修改的文件` };
  }
  return null;
}

/** Human-readable text for a failed rewind/edit. */
function rewindErrorText(error) {
  const raw = String(error?.message || error || '');
  if (/session_busy|busy|active turn|lease/i.test(raw)) {
    return 'Hermes 正在回复或压缩会话：先按 Stop，再编辑/回滚。';
  }
  if (/compacted/i.test(raw)) {
    return '这条消息已被上下文压缩，无法回滚。';
  }
  if (/no longer in session history|not_found/i.test(raw)) {
    return '这条消息已经不在服务端历史里（可能已被回滚），已刷新会话。';
  }
  return `回滚失败：${raw || '未知错误'}`;
}

/**
 * Facade for the Hermes chat workspace: owns the centralized chat reducer and
 * active-session orchestration (create/resume/send/prompt responses/drafts),
 * composing connection lifecycle (useHermesConnection) and session list
 * lifecycle (useHermesSessions). The returned shape is the public contract
 * consumed by ChatWorkspace.
 */
export function useHermesChat() {
  const [state, dispatch] = useReducer(
    chatReducer,
    undefined,
    createInitialChatState,
  );
  const [draft, setDraft] = useState('');
  // 会话切换序号：每次用户发起 resumeSession 就 +1。Transcript 用它（而不是
  // sessionKey）重置滚动跟随——sessionKey 要等 WS 绑定才变，滞后 1-3 秒，
  // 期间用户往上翻历史会被旧的「跟随重置」拽回底部。
  const [sessionSwitchSeq, setSessionSwitchSeq] = useState(0);
  // 正在回滚/编辑的用户消息 id：按钮据此显示 spinner 并防止重复点击。
  const [rewindingId, setRewindingId] = useState(null);

  // One-time cleanup for the legacy unbound "new" draft. Older builds saved
  // composer text under this key and restored it whenever a conversation was
  // created, so an already-sent message could reappear in a fresh chat.
  useEffect(() => {
    saveDraft('new', '');
  }, []);

  // Profile selects a runtime instance (one runtime = one Hermes profile).
  // Runtimes live in a module-level pool keyed by profile and are refcounted:
  // remounting the chat page reacquires the same instance, so a warm WebSocket
  // (and its bootstrap cache) survives sidebar detours instead of being torn
  // down and rebuilt on every visit. The connection hook releases on
  // unmount/profile-swap; the pool parks a fully-released runtime briefly
  // before disconnecting it.
  const [profileName, setProfileName] = useState(
    () => loadPanelState().hermesProfile || '',
  );
  const [pendingModel, setPendingModel] = useState(null);
  const pendingModelRef = useRef(null);
  useEffect(() => {
    pendingModelRef.current = pendingModel;
  }, [pendingModel]);
  const getRuntime = useCallback(
    (profile) => acquireHermesRuntime(profile || ''),
    [],
  );
  const runtime = useMemo(
    () => getRuntime(profileName),
    [getRuntime, profileName],
  );
  const profile = runtime.descriptor.profile || '';

  const stateRef = useRef(state);
  // 本界面当前绑定的 live 会话 id，在 session.bound 的同一个同步片段里写入。
  // WS 事件可能在 React 提交这次 dispatch 之前就到（bind RPC 返回后的第一批
  // delta），用 stateRef 判断会误杀；用 ref 才是「此刻属于谁」的准确答案。
  const boundLiveIdRef = useRef(null);
  const resumeSessionRef = useRef(null);
  const sessionGenRef = useRef(0);
  // Generation boundary for profile switches: every async continuation
  // captures the current profile generation and abandons work if it changed.
  const profileGenRef = useRef(0);
  const pendingResumeGenRef = useRef(null);
  const transcriptWriteTimer = useRef(null);
  const cacheStoreRef = useRef(null);
  /* Files dropped into the composer are staged immediately so the upload bar
     is visible before Send. prepareAttachments reuses these transfers. */
  const stagedUploadsRef = useRef(new WeakMap());
  /* In-flight model switch. Sends await it so a turn can never start on the
     model the user just replaced (Hermes emits `session.info` only after it
     rebuilds the live agent, which can take ~20s on a cold resume). */
  const modelSwitchRef = useRef(null);

  const cacheStore = useCallback(() => {
    if (!cacheStoreRef.current) cacheStoreRef.current = getLocalStore();
    return cacheStoreRef.current;
  }, []);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const getActiveSessionIds = useCallback(() => {
    const current = stateRef.current;
    return [current.liveSessionId, current.storedSessionId];
  }, []);

  const sessionsApi = useHermesSessions({
    runtime,
    cacheStore,
    profile,
    getActiveSessionIds,
  });

  const handleConnectionState = useCallback((connectionState) => {
    dispatch({ type: 'connection', payload: connectionState });
  }, []);

  const handleGatewayEvent = useCallback(
    (event) => {
      // Runtime pool 会把同一个热 WebSocket 交给下一个界面（/chat → 作业页的
      // 「问 Hermes」，或从一条作业换到下一条）。这条连接还绑在上一个界面
      // 留下的会话上，它的事件（delta、session.info、complete）会落进一个
      // 还没绑定任何会话的新 reducer，表现就是「这里混进了别的对话」。
      // 在自己绑定会话之前，带 session_id 的事件不可能是本界面的；绑定后
      // 同一个判断继续挡掉上一个会话的残余事件。被丢掉的内容不会丢：接下来
      // `session.bound` 之后会用 REST/缓存把该会话的完整历史载进来。
      if (event?.session_id && event.session_id !== boundLiveIdRef.current)
        return;
      dispatch({ type: 'event', payload: event });
      // Write-through: snapshot the transcript when a turn completes
      // (debounced — streaming deltas never hit the cache).
      if (event?.params?.type === 'message.complete') {
        if (transcriptWriteTimer.current)
          clearTimeout(transcriptWriteTimer.current);
        transcriptWriteTimer.current = setTimeout(() => {
          transcriptWriteTimer.current = null;
          const current = stateRef.current;
          if (current.storedSessionId && current.messages.length > 0) {
            // Only canonical REST-origin rows may be persisted; live WS rows
            // are ephemeral and lack stable DB ids.
            const canonical = current.messages.filter(
              (message) => !message.provisional,
            );
            if (canonical.length > 0) {
              writeTranscript(
                cacheStore(),
                current.storedSessionId,
                {
                  messages: canonical,
                  title: current.title,
                },
                { profile },
              );
            }
          }
        }, 2000);
      }
    },
    [cacheStore, profile],
  );

  const getSessionSnapshot = useCallback(
    () => ({
      storedSessionId: stateRef.current.storedSessionId,
      running: stateRef.current.running,
    }),
    [],
  );

  // After (re)connect: refresh the profile-scoped list, and if a profile switch
  // is pending, reopen that profile's most recent session (or stay in new-chat).
  const refreshSessions = sessionsApi.refreshSessions;
  const handleConnected = useCallback(async () => {
    await refreshSessions();
    const gen = pendingResumeGenRef.current;
    if (gen == null || gen !== profileGenRef.current) return;
    pendingResumeGenRef.current = null;
    try {
      const list = await runtime.sessions.list({ limit: 50, order: 'recent' });
      if (profileGenRef.current !== gen) return;
      const recent = (list.sessions || [])[0];
      const id = recent?.session_id || recent?.id;
      if (id) await resumeSessionRef.current?.(id);
    } catch {
      // most-recent reopen is best-effort; new-chat state remains
    }
  }, [refreshSessions, runtime]);

  const connection = useHermesConnection({
    runtime,
    cacheStore,
    onConnectionState: handleConnectionState,
    onEvent: handleGatewayEvent,
    getSnapshot: getSessionSnapshot,
    resumeSessionRef,
    onConnected: handleConnected,
  });
  const { bootstrapError: connectionBootstrapError, ensureConnected } =
    connection;
  const {
    sessions,
    sessionsLoading,
    sessionsError,
    query,
    setQuery,
    addSession,
    renameSession: renameSessionInList,
    removeSession: removeSessionFromList,
  } = sessionsApi;

  const createSession = useCallback(async () => {
    await ensureConnected();
    const pending = pendingModelRef.current;
    const result = await runtime.sessions.create({
      source: 'gui',
      ...(pending?.id
        ? {
            model: pending.id,
            ...(pending.provider ? { provider: pending.provider } : {}),
          }
        : {}),
    });
    const storedSessionId = result.stored_session_id || result.session_id;
    boundLiveIdRef.current = result.session_id;
    dispatch({
      type: 'session.bound',
      payload: {
        liveSessionId: result.session_id,
        storedSessionId,
        title: result.info?.title || 'New chat',
        model: result.info?.model,
      },
    });
    dispatch({ type: 'history.loaded', payload: { messages: [] } });
    // A new conversation always starts empty: never restore the unbound
    // "new" draft here, otherwise the last message typed before the session
    // was created reappears in the composer.
    saveDraft('new', '');
    setDraft('');
    // The pending choice is now applied and confirmed by session.bound; drop it.
    if (pending?.id) setPendingModel(null);
    // 乐观插入侧边栏，然后后台刷新。此前这里是 `await refreshSessions()`：
    // 点击「新建对话」要等两页会话列表（约 330KB）下载完才返回，远端访问
    // 下就是几秒钟的卡顿。服务端行会在后台刷新完成时覆盖这条乐观记录。
    addSession({
      id: storedSessionId,
      title: result.info?.title || 'New chat',
      model: result.info?.model || pending?.id || null,
      message_count: 0,
      started_at: new Date().toISOString(),
      last_active: new Date().toISOString(),
      is_active: true,
    });
    void refreshSessions();
    return result;
  }, [addSession, ensureConnected, refreshSessions, runtime, setPendingModel]);

  // Rehydrate prompts the client missed while detached. `session.resume`
  // returns the open server→client requests (`open_requests`, answerable in
  // place) plus the legacy `pending_approval` / `pending_clarify` snapshots
  // (answerable via the `approval.respond` RPC only). Prefer the live srq
  // frames; fall back to the snapshots only for kinds no srq request covers.
  // 与 `history.loaded` 的先后顺序不再有影响：同会话的重同步保留 prompt 卡片，
  // 只有真正切换会话（session.selecting / session.bound / 跨会话的
  // history.loaded）才清。此前这里依赖「必须晚于 history.loaded」，而两条链是
  // 并行的，REST 链的权威同步通常后落地，卡片就被冲掉了（重开会话时 AI 的提问
  // 一闪即消失）。
  const dispatchPendingPrompts = useCallback((result, liveSessionId) => {
    const openRequests = Array.isArray(result?.open_requests)
      ? result.open_requests
      : [];
    const kindOf = (method) =>
      method === 'approval'
        ? 'approval'
        : method === 'clarify'
          ? 'clarify'
          : method === 'sudo'
            ? 'sudo'
            : method === 'secret'
              ? 'secret'
              : null;
    const covered = new Set();
    for (const request of openRequests) {
      if (!kindOf(request?.method)) continue;
      if (request?.params?.session_id !== liveSessionId) continue;
      covered.add(request.method);
      dispatch({
        type: 'serverRequest.prompt',
        payload: {
          request: {
            id: request.id,
            method: request.method,
            params: request.params || {},
          },
        },
      });
    }
    const approval = result?.pending_approval;
    const clarify = result?.pending_clarify;
    if (!approval && !clarify) return;
    dispatch({
      type: 'prompt.pending',
      payload: {
        approval: approval && !covered.has('approval') ? approval : null,
        clarify: clarify && !covered.has('clarify') ? clarify : null,
      },
    });
  }, []);

  // Protocol-v7 blocking prompts arrive as server→client JSON-RPC requests
  // (`approval`, `clarify`, `sudo`, `secret`). Claim only the ones belonging
  // to the open session (another attached client, e.g. the Hermes dashboard,
  // owns the rest); the user answers later through the card via
  // answerServerRequest. Unhandled methods MUST stay unclaimed (`undefined`):
  // an error reply (-32601) settles the request for EVERY attached client,
  // which once turned a `vault.save_login` prompt into an instant
  // `save_declined` before the dashboard could show it (2026-10-08). When
  // WorkDash is the only client, an unhandled prompt then waits out its
  // backend deadline — the acceptable cost of never stealing another surface's
  // prompt.
  useEffect(() => {
    const PROMPT_METHODS = new Set(['approval', 'clarify', 'sudo', 'secret']);
    return runtime.onServerRequest(({ id, method, params }) => {
      if (!PROMPT_METHODS.has(method)) return undefined;
      if (!stateRef.current.liveSessionId) return undefined;
      if (params?.session_id !== stateRef.current.liveSessionId) {
        return undefined;
      }
      dispatch({
        type: 'serverRequest.prompt',
        payload: { request: { id, method, params: params || {} } },
      });
      return undefined;
    });
  }, [runtime]);

  const resumeSessionInner = useCallback(
    async (sessionId) => {
      // 用户意图先行：滚动跟随的重置挂在这次点击上（见 Transcript.switchSeq），
      // 不等 WS 绑定落地。
      setSessionSwitchSeq((n) => n + 1);
      const gen = ++sessionGenRef.current;
      const pgen = profileGenRef.current;
      const isCurrent = () =>
        gen === sessionGenRef.current && pgen === profileGenRef.current;
      const openedAt = Date.now();
      let warm = false;
      // `session.resume` returns the authoritative live-turn state. Kept per
      // call so a history.loaded landing after it (authoritative sync, stale
      // retry) can re-apply the live state instead of leaving the session
      // looking idle mid-turn.
      const liveResume = { result: null, storedSessionId: null };
      const applyLiveState = (result) => {
        if (result) liveResume.result = result;
        if (!liveResume.result || !isCurrent()) return;
        dispatch({ type: 'resume.live', payload: liveResume.result });
      };

      // Local-first: render the cached snapshot before any network roundtrip.
      const cached = await readTranscript(cacheStore(), sessionId, profile);
      if (cached && isCurrent()) {
        warm = true;
        dispatch({
          type: 'history.loaded',
          payload: {
            messages: cached.messages,
            title: cached.title,
            fromCache: true,
          },
        });
        markSync(cacheStore(), 'agent-open', {
          warm: true,
          openMs: Date.now() - openedAt,
        });
      }

      // 先解析到 live tip（REST，一次往返），然后把两条链**并行**跑起来：
      //  REST 链：会话元数据 → 权威历史同步 → 落地渲染/写缓存（不需要 WS）
      //  WS   链：ensureConnected → session.resume → 绑定 → usage → prompts
      // 串行时每一次往返都叠加接入路径的延迟（隧道/代理），这是嵌入版切换
      // 明显比原生界面慢的主要原因 —— 原生界面只有一条已建好的 WS 长连接。
      // resolveResumeTarget refuses delegate/branch/reset children, which the
      // REST latest-descendant endpoint does not filter — resuming one of
      // those renders the sub-agent's internal transcript and poisons the
      // parent's transcript cache via aliasing.
      const targetId = await resolveResumeTarget(sessionId, {
        getLatestDescendant: runtime.sessions.getLatestDescendant,
        getSession: runtime.sessions.get,
      });
      if (!isCurrent()) return null;

      // 权威同步（可重入）：REST 拉元数据 + 历史对账，落地渲染/写缓存。
      // 返回 { ok }；stale: true 表示权威同步失败、退回了旧快照 ——
      // 这正是"切回来记录缺一段、过好久才回来"的现场：缓存快照天然
      // 旧一段（进行中的消息不入缓存），补齐又撞上网关忙。
      const syncTranscriptOnce = async () => {
        // Fetch cheap metadata, then use the integer message id cursor to
        // decide whether we can skip transfer, append a tail, or need a full
        // replace.
        let sessionRow;
        try {
          sessionRow = await runtime.sessions.get(targetId);
        } catch {
          sessionRow = null;
        }
        if (!isCurrent()) return null;
        // Cold stats: the REST row carries lifetime token/cost/count columns
        // the live usage ticker never reports (resumed + ended sessions).
        dispatch({ type: 'stats.cold', payload: sessionRow });

        const reconcileArgs = {
          cached,
          sessionRow,
          storedSessionId: targetId,
          // WS 的历史投影没有 DB id，本来就会忽略；并行化后 resume 结果也
          // 不必等 —— 无缓存兜底场景（无缓存 + 同步失败）由重试与明示兜底。
          rpcMessages: undefined,
          isCurrent,
          fetchMessages: runtime.sessions.getMessages,
        };
        let reconciliation;
        try {
          reconciliation = await reconcileTranscript(reconcileArgs);
        } catch (error) {
          // 网关忙时 REST 偶发瞬断（fetch 报 Load failed/Failed to fetch）：
          // 先重试一次再放弃 —— 首次打开无缓存的会话，失败就是白屏/报错。
          if (!isCurrent()) throw error;
          await new Promise((resolve) => setTimeout(resolve, 1500));
          if (!isCurrent()) throw error;
          reconciliation = await reconcileTranscript(reconcileArgs);
        }
        if (!isCurrent()) return null;
        if (reconciliation.status === 'rpc-fallback') {
          dispatch({
            type: 'history.loaded',
            payload: {
              messages: reconciliation.messages,
              title: sessionRow?.title || cached?.title || '',
              storedSessionId: liveResume.storedSessionId || targetId,
              provisional: true,
            },
          });
          // history.loaded 会清掉 running（跨会话时还清 prompts）：若 resume
          // 已回来，立刻把真实 live 状态补挂回去。
          applyLiveState();
          return { ok: true };
        }

        // 静默退回旧快照的检测：cursor 与 cached 同引用 = 权威同步失败走了
        // 缓存兜底（transcriptSync 的既有契约）。不能装没事 —— 明说缺口，
        // 并交给外层的自动补齐循环。
        if (
          reconciliation.mode === 'skip' &&
          reconciliation.cursor === cached
        ) {
          const deficit =
            sessionRow &&
            sessionRow.message_count > (cached?.canonicalCount || 0)
              ? sessionRow.message_count - (cached?.canonicalCount || 0)
              : null;
          dispatch({
            type: 'error',
            payload: {
              message:
                deficit != null
                  ? `本地快照落后 ${deficit} 条：最新消息暂时没同步上（网关暂时不可达，消息没有丢），正在自动重试补全。`
                  : '本地快照可能不是最新：暂时没能从网关确认（消息没有丢），正在自动重试补全。',
            },
          });
          return { ok: false, stale: true };
        }

        const { messages, cursor, mode: syncMode } = reconciliation;

        dispatch({
          type: 'history.loaded',
          payload: {
            messages,
            title: sessionRow?.title || cached?.title || '',
            storedSessionId: liveResume.storedSessionId || targetId,
          },
        });
        // 同上：resume 的 live 状态必须压在最后一次 history.loaded 之上。
        applyLiveState();

        // Authoritative snapshot replaces cache; alias under every id so the
        // next open finds it regardless of which id the sidebar supplied.
        await writeTranscript(
          cacheStore(),
          targetId,
          {
            messages,
            title: sessionRow?.title || cached?.title || '',
            canonicalCount: cursor.canonicalCount,
            messageCount: cursor.messageCount,
            lastMessageId: cursor.lastMessageId,
            lastActivityAt: cursor.lastActivityAt,
          },
          { aliases: [sessionId, targetId], profile },
        );
        markSync(cacheStore(), 'agent-open', {
          warm,
          openMs: warm ? undefined : Date.now() - openedAt,
          reconcileMs: Date.now() - openedAt,
          mode: syncMode,
        });
        return { ok: true };
      };

      const restChain = (async () => {
        const outcome = await syncTranscriptOnce();
        if (outcome?.stale) {
          // 自动补齐：不再等用户手动重开会话。退避 5s/15s/30s；任何一次
          // 切换都会换 generation，isCurrent 失败即停，不会跟新会话打架。
          const resync = async (attempt) => {
            if (attempt > 2 || !isCurrent()) return;
            await new Promise((resolve) =>
              setTimeout(
                resolve,
                attempt === 0 ? 5000 : attempt === 1 ? 15000 : 30000,
              ),
            );
            if (!isCurrent()) return;
            const retry = await syncTranscriptOnce().catch(() => null);
            if (retry?.stale) await resync(attempt + 1);
          };
          resync(0);
        }
        return outcome;
      })();

      const wsChain = (async () => {
        // Bind the live session via WS. The RPC history projection lacks DB
        // ids, so result.messages is ignored in favour of authoritative REST
        // rows (omit_messages makes the RPC cheap).
        await ensureConnected();
        if (!isCurrent()) return null;
        const result = await runtime.sessions.resume(targetId);
        if (!isCurrent()) return null;

        const liveSessionId = result.session_id || targetId;
        const storedSessionId =
          result.stored_session_id ||
          result.info?.stored_session_id ||
          targetId;
        // REST 链落地 history.loaded 时要用**同一个** id：网关回传的
        // stored_session_id 万一和 resolveResumeTarget 的结果不同形，两边各报
        // 一个 id 会被 reducer 判成「跨会话」而清掉刚挂回来的提问卡片。
        liveResume.storedSessionId = storedSessionId;
        const title = result.info?.title || result.title || cached?.title || '';
        boundLiveIdRef.current = liveSessionId;

        dispatch({
          type: 'session.bound',
          payload: {
            liveSessionId,
            storedSessionId,
            title,
            model: result.info?.model,
          },
        });

        // One-shot usage snapshot: the ~1/s ticker only runs mid-turn, so a
        // resumed session would otherwise show nothing until the next prompt.
        // The result also seeds the baseline so live deltas stack on top of
        // the cold REST row instead of double-counting (or masking) history.
        runtime.sessions
          .usage(liveSessionId)
          .then((usage) => {
            if (!isCurrent()) return;
            dispatch({ type: 'usage.baseline', payload: usage });
            dispatch({ type: 'usage.set', payload: usage });
          })
          .catch(() => {});

        dispatchPendingPrompts(result, liveSessionId);
        // The gateway re-emits no events for a turn already in flight — the
        // resume result is the only source of running/status/inflight.
        applyLiveState(result);
        return { result, storedSessionId };
      })();

      let restOk;
      let ws;
      try {
        [restOk, ws] = await Promise.all([restChain, wsChain]);
      } catch (error) {
        // 一条链失败时另一条可能仍在写状态：等它收尾再抛，避免竞态乱序。
        await restChain.catch(() => {});
        throw error;
      }
      if (!isCurrent()) return null;

      setDraft(loadDraft(ws?.storedSessionId || targetId));
      // 不在这里整份刷新侧边栏：每次切换都会拉两页会话列表（约 330KB），
      // 既和正在下载的会话历史抢带宽，又要重新渲染 240+ 行。列表已经在
      // 连接、新建、重命名、删除时刷新，切换本身不会改变它。
      return ws?.result ?? null;
    },
    [cacheStore, dispatchPendingPrompts, ensureConnected, profile, runtime],
  );

  /**
   * 乐观切换包装。点击侧边栏立刻把高亮挪到目标会话（session.selecting），
   * 不等网关绑定落地 —— 网关忙时（errors.log 里见过 72 秒的事件循环阻塞）
   * session.bound 迟迟不来，没有这一步的话高亮停在旧会话、侧边栏看起来
   * 像点不动。超时或失败时撤掉乐观高亮，原因写进 state.error（侧边栏可见）；
   * 如果 resume 最终还是成功了，session.bound 会清掉 error 并接管高亮。
   */
  const resumeSession = useCallback(
    async (sessionId) => {
      dispatch({ type: 'session.selecting', payload: { sessionId } });
      let settled = false;
      let timer = null;
      let extensions = 0;
      // 30 秒无任何进展才报超时；但"已绑定到目标会话、正在拉全量历史"
      // 算进展（无缓存的大会话在网关忙时拉取可以远超 30 秒），续期最多
      // 两次 —— 报错的前提是它真的卡死，而不是它慢。
      const armTimer = () => {
        timer = setTimeout(function tick() {
          if (settled) return;
          const current = stateRef.current;
          if (current.pendingSessionId !== sessionId) return;
          if (!current.switching) {
            // 缓存快照已经渲染、内容已经在屏幕上：剩下的只是后台权威同步。
            // 这时候报错只会吓到用户 —— 静默收尾，但要清掉仍挂着的
            // pendingSessionId（发送守卫看的是它；绑定事件一直不来时，
            // 不清会让 composer 永久拒绝发送）。
            settled = true;
            if (stateRef.current.pendingSessionId === sessionId) {
              dispatch({ type: 'session.selectFailed', payload: {} });
            }
            return;
          }
          if (extensions < 2 && current.storedSessionId === sessionId) {
            extensions += 1;
            armTimer();
            return;
          }
          dispatch({
            type: 'session.selectFailed',
            payload: {
              message:
                '切换会话超时：Hermes 网关暂时没有响应（可能正在处理长任务）。高亮已还原，稍后可重试。',
            },
          });
        }, 30000);
      };
      armTimer();
      try {
        const result = await resumeSessionInner(sessionId);
        settled = true;
        clearTimeout(timer);
        return result;
      } catch (error) {
        settled = true;
        clearTimeout(timer);
        dispatch({
          type: 'session.selectFailed',
          payload: {
            message: `切换会话失败：${error?.message || String(error)}`,
          },
        });
        return null;
      }
    },
    [resumeSessionInner],
  );

  useEffect(() => {
    resumeSessionRef.current = resumeSession;
  }, [resumeSession]);

  useEffect(
    () => () => {
      if (transcriptWriteTimer.current)
        clearTimeout(transcriptWriteTimer.current);
    },
    [],
  );

  const stageAttachment = useCallback(async (file, onProgress) => {
    if (!file) throw new Error('no file to stage');
    const existing = stagedUploadsRef.current.get(file);
    if (existing) return existing;
    const promise = stageChatFile(file, onProgress);
    stagedUploadsRef.current.set(file, promise);
    try {
      return await promise;
    } catch (error) {
      stagedUploadsRef.current.delete(file);
      throw error;
    }
  }, []);

  /**
   * 「结果未知」对账：submit 超时后不盲目复位 running（网关可能已在处理，
   * 复位会诱导重复发送）。观察窗口 10s：
   *  - turn 事件已开始（activeTurnId / message.start）→ 交给事件流收尾；
   *  - 连接仍断 → 继续等（重连后的 resume 会以服务端 inflight 快照对账）；
   *  - 连接已恢复且窗口内无任何活动 → 判定未送达，dispatch error 复位。
   */
  const scheduleOutcomeReconcile = useCallback(() => {
    const deadline = Date.now() + 60000;
    const check = () => {
      window.setTimeout(() => {
        const snap = stateRef.current;
        if (!snap.running) return; // 已被别处复位/收尾
        if (snap.activeTurnId) return; // turn 事件已开始，事件流自己收尾
        if (snap.connectionState === 'open') {
          dispatch({
            type: 'error',
            payload: {
              message:
                '发送结果未知已确认：超时窗口内网关无响应，这条消息没有送达，请重新发送。',
            },
          });
        } else if (Date.now() < deadline) {
          check();
        }
        // 超过 deadline 仍未连接：保留未知态，重连 resume 负责终态。
      }, 10000);
    };
    check();
  }, []);

  const sendMessage = useCallback(
    async (text, attachments = [], onProgress) => {
      const trimmed = String(text || '').trim();
      if (!trimmed && attachments.length === 0) return;
      // Do not send into the session we are leaving: during a switch the
      // composer can be focused while `liveSessionId` is still the old one.
      // The message would silently land in the wrong conversation.
      if (stateRef.current.pendingSessionId) {
        throw new Error('会话还在加载中，请等当前会话打开后再发送');
      }

      await ensureConnected();
      let liveSessionId = stateRef.current.liveSessionId;
      let storedSessionId = stateRef.current.storedSessionId;

      if (!liveSessionId) {
        const created = await createSession();
        liveSessionId = created.session_id;
        storedSessionId = created.stored_session_id || created.session_id;
      }

      const images = attachments.filter((file) =>
        String(file.type || '').startsWith('image/'),
      );

      const { attachmentBlocks, attachmentErrors } = await prepareAttachments(
        attachments,
        {
          attachImage: (image) =>
            runtime.prompt.attachImage(liveSessionId, image),
          attachImagePath: (path, filename) =>
            runtime.prompt.attachImagePath(liveSessionId, path, filename),
          attachFile: (file) => runtime.prompt.attachFile(liveSessionId, file),
          onProgress,
          stagedUploads: stagedUploadsRef.current,
        },
      );

      if (attachmentErrors.length > 0) {
        dispatch({
          type: 'error',
          payload: {
            message: `Message not sent — could not read attachment${attachmentErrors.length > 1 ? 's' : ''}: ${attachmentErrors.join('; ')}`,
          },
        });
        throw Object.assign(new Error('attachment send aborted'), {
          code: 'ATTACHMENT_ABORT',
        });
      }

      dispatch({
        type: 'user.message',
        payload: {
          text: trimmed,
          attachments: attachments.map((file) => ({
            name: file.name,
            type: file.type,
            size: file.size,
          })),
        },
      });

      // 失败保留输入（确认要求）：草稿与输入框只在 submit 真正成功后清空。
      // 此前 dispatch user.message 后立刻清空，submit 一失败用户就同时
      // 失去输入框内容和重试能力。
      try {
        // A model switch rebuilds the live agent before `session.info` lands
        // (up to ~20s on a cold resume). Submit only after it settles so this
        // turn runs on the model the user just picked. The user bubble above
        // is already on screen, so this wait is invisible.
        if (modelSwitchRef.current) {
          await modelSwitchRef.current.catch(() => {});
        }

        // A retried switch may have re-bound a fresh live id; submit there.
        const targetLiveId = stateRef.current.liveSessionId || liveSessionId;
        await runtime.prompt.submit(
          targetLiveId,
          trimmed + attachmentBlocks.join('') ||
            (images.length > 0 ? '(attached image)' : '(attached file)'),
        );
      } catch (error) {
        const message = String(error?.message || error || '').trim();
        // 结果未知：RPC 超时或连接在 submit 后中断——网关可能已在处理这条
        // 消息，盲目复位 running 会诱导用户重发造成重复。标记未知并触发
        // 一次对账（REST 回读 running/inflight），由对账结果决定终态。
        if (/timed out/i.test(message) || error?.code === 'RPC_TIMEOUT') {
          dispatch({
            type: 'send.unknown',
            payload: {
              message: '发送结果未知（连接超时），正在确认是否已送达…',
            },
          });
          scheduleOutcomeReconcile();
        } else {
          // 确定未发出（本地连接错误/切换守卫等）：复位 running，让用户
          // 立刻能重试；输入框内容由 Composer catch 保留（草稿未清）。
          dispatch({
            type: 'error',
            payload: {
              message: `发送失败：${message || 'Hermes 连接可能已断开，正在重连…'}`,
            },
          });
        }
        throw error;
      }

      // 成功：现在才清草稿与输入框。函数式更新——只清"还是这条消息"的
      // 草稿，submit 等待期间用户若已开始输入新内容则不动它。
      saveDraft(storedSessionId || 'new', '');
      // The message may have been composed before the session was bound (draft
      // key "new"). Clear that legacy key too so it cannot be restored later.
      saveDraft('new', '');
      setDraft((current) => (current === text ? '' : current));
      // 发完消息不需要等整份列表刷新：它是侧边栏排序用的，和流式回复
      // 抢带宽反而拖慢首字。后台刷新即可。
      void refreshSessions();
    },
    [createSession, ensureConnected, refreshSessions, scheduleOutcomeReconcile, runtime],
  );

  const stop = useCallback(async () => {
    const liveSessionId = stateRef.current.liveSessionId;
    if (!liveSessionId) return;
    // 本地先清 running/streaming，再去发 RPC。以前这里 `connectionState !==
    // 'open'` 直接 return，重连窗口里按 Stop 等于什么都没发生；而网关那侧
    // turn 已经结束（刷新后恢复的会话就是这样）时，interrupt 会成功返回但
    // 不再发 message.complete，界面就永久停在「AI 还在回复」。先本地落地，
    // 保证按钮永远有反馈；真正的回复若还在流，后续 delta 会重新置回 running。
    dispatch({ type: 'turn.stopped' });
    try {
      if (runtime.connectionState !== 'open') await ensureConnected();
      await runtime.sessions.interrupt(liveSessionId);
    } catch {
      // 本地已经是停止态；重连循环会把真实状态重新同步回来。
    }
  }, [ensureConnected, runtime]);

  /**
   * Resolve the canonical (durable) user row a rewind should target.
   *
   * Rows loaded from REST already carry the DB id. A message we just sent is
   * still provisional (local `user-<ts>` id), so read the authoritative
   * transcript and match it: content first, then the same ordinal from the
   * end of the user turns (robust when the gateway rewrote the text, e.g. an
   * attachment placeholder).
   */
  const resolveRewindTarget = useCallback(
    async (message) => {
      const liveSessionId = stateRef.current.liveSessionId;
      if (!liveSessionId) {
        throw new Error('当前会话还没有连接到 Hermes，无法回滚');
      }
      const numeric = Number(message?.id);
      const localTs = epochSeconds(message?.timestamp);
      const localUsers = stateRef.current.messages.filter(
        (row) => row.role === 'user',
      );
      let localIndex = localUsers.indexOf(message);
      if (localIndex < 0) {
        localIndex = localUsers.findIndex((row) => row.id === message.id);
      }
      const localTurns =
        localIndex >= 0 ? Math.max(1, localUsers.length - localIndex) : 1;
      if (Number.isSafeInteger(numeric) && numeric > 0 && localTs) {
        return {
          liveSessionId,
          targetId: numeric,
          targetTs: localTs,
          turns: localTurns,
        };
      }

      const history = await runtime.sessions.getMessages(
        stateRef.current.storedSessionId || liveSessionId,
        {},
      );
      const userRows = (history?.messages || []).filter(
        (row) =>
          row?.role === 'user' &&
          Number.isSafeInteger(Number(row.id)) &&
          Number(row.id) > 0,
      );
      if (userRows.length === 0) {
        throw new Error('服务端还没有保存这条消息，稍等片刻再试');
      }

      // Prefer object identity over id: two messages sent within the same
      // millisecond can share an id (`user-<ts>`), and matching the first id
      // would point the ordinal at the wrong turn.
      const ordinalFromEnd =
        localIndex >= 0 ? localUsers.length - 1 - localIndex : 0;
      const byOrdinal = userRows[userRows.length - 1 - ordinalFromEnd];

      const content = String(message?.content || '').trim();
      const matches = [];
      if (content) {
        for (let i = userRows.length - 1; i >= 0; i -= 1) {
          const candidate = historyContent(userRows[i].content).trim();
          // Attachment extraction appends text server-side, so a stored row may
          // extend what the bubble shows: accept a prefix either way.
          const same =
            candidate === content ||
            candidate.startsWith(content) ||
            content.startsWith(candidate);
          if (same) {
            matches.push({
              row: userRows[i],
              ordinal: userRows.length - 1 - i,
            });
          }
        }
      }
      // Repeated prompts ("hi" twice) are common: prefer the match at the
      // expected ordinal from the end, not just the newest copy.
      const byContent =
        matches.find((match) => match.ordinal === ordinalFromEnd)?.row ||
        matches[0]?.row ||
        null;
      if (!byContent && ordinalFromEnd === 0 && content) {
        // The newest local row has no canonical counterpart yet: rewinding the
        // last canonical turn would take back the wrong message.
        const newest = historyContent(
          userRows[userRows.length - 1]?.content,
        ).trim();
        if (!newest.startsWith(content) && !content.startsWith(newest)) {
          throw new Error('服务端还没有保存这条消息，稍等片刻再试');
        }
      }

      const row = byContent || byOrdinal || userRows[userRows.length - 1];
      const targetId = Number(row?.id);
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        throw new Error('找不到这条消息在服务端的记录');
      }
      // The target user row's timestamp is the file-restore cutoff: every
      // edit the agent made after this turn started has a later tool time.
      const targetTs =
        epochSeconds(row?.timestamp) || epochSeconds(message?.timestamp);
      // How many user turns `session.undo` must drop: from this row to the end
      // of the authoritative transcript. The server count avoids over-dropping
      // when a local optimistic row never persisted.
      const targetIndex = userRows.findIndex(
        (candidate) => Number(candidate.id) === targetId,
      );
      const turns =
        targetIndex >= 0
          ? Math.max(1, userRows.length - targetIndex)
          : localTurns;
      return { liveSessionId, targetId, targetTs, turns };
    },
    [runtime],
  );

  /**
   * The shared rewind path for edit / rollback / regenerate:
   *  1. resolve the durable user row and how many user turns to drop,
   *  2. `session.undo` once per turn (the dashboard backend's rewind),
   *  3. drop the same tail locally,
   *  4. restore files the agent edited during the undone turns,
   *  5. optionally resend the new text (edit / regenerate), otherwise prefill
   *     the composer with the rewound text so the user can adjust it.
   */
  const runRewind = useCallback(
    async (message, { resendText } = {}) => {
      if (stateRef.current.running) {
        throw new Error('Hermes 正在回复中，请先停止再编辑或回滚');
      }
      // During a session switch the cached transcript already shows the target
      // session, but `liveSessionId` still identifies the one being left. A
      // rewind in that window would undo turns of the WRONG conversation while
      // only trimming the visible transcript locally — it then looks like the
      // messages vanish until a reload. Wait for `session.bound`.
      if (
        stateRef.current.pendingSessionId ||
        stateRef.current.switching
      ) {
        throw new Error('会话还在加载中，等当前会话打开后再编辑或回滚');
      }
      setRewindingId(message.turn_id || message.id);
      try {
        await ensureConnected();
        const { liveSessionId, targetId, targetTs, turns } =
          await resolveRewindTarget(message);
        const receipt = await runtime.sessions.rewind(liveSessionId, targetId, {
          turns,
        });
        if (!receipt || Number(receipt.rewound_count ?? 0) <= 0) {
          throw new Error('没有可回滚的消息（可能已经回滚过）');
        }
        dispatch({
          type: 'messages.truncateFrom',
          payload: { messageId: message.id, turnId: message.turn_id },
        });

        // Files first (before a resend starts the next turn): the plugin mirror
        // restores every path the agent edited at/after this user row. This is
        // best-effort — a deployment without the plugin must not lose the
        // transcript rewind.
        let fileFeedback = null;
        let fileErrorText = '';
        if (targetTs) {
          try {
            const restore = await requestFileRollback({
              sessionId: liveSessionId,
              storedSessionId: stateRef.current.storedSessionId,
              since: targetTs,
            });
            fileFeedback = fileRestoreFeedback(restore);
          } catch (error) {
            const raw = String(error?.message || error || '').trim();
            fileErrorText = `消息已回滚；文件恢复失败：${raw || '未知错误'}`;
          }
        }

        if (resendText != null) {
          await sendMessage(resendText);
        } else {
          const text = String(message.content || '');
          setDraft(text);
          if (stateRef.current.storedSessionId) {
            saveDraft(stateRef.current.storedSessionId, text);
          }
          saveDraft('new', '');
        }

        // Reported after the resend/prefill: `user.message` clears `error`,
        // and an error banner must never flip a freshly started turn to idle.
        if (fileErrorText) {
          dispatch({
            type: 'status.update',
            payload: { text: fileErrorText },
          });
        } else if (fileFeedback) {
          dispatch({
            type: 'status.update',
            payload: { text: fileFeedback.text },
          });
        }
        // A plain rollback only raises a banner when file restore actually had
        // a problem. `fileFeedback` is null when the turn touched no files —
        // treating that as a warning surfaced a generic "Hermes error" even
        // though the message rollback had succeeded.
        const fileWarning =
          fileErrorText ||
          (fileFeedback && fileFeedback.level !== 'info'
            ? fileFeedback.text
            : '');
        if (resendText == null && fileWarning) {
          dispatch({
            type: 'error',
            payload: { message: fileWarning },
          });
        }
        void refreshSessions();
        return receipt;
      } finally {
        setRewindingId(null);
      }
    },
    [
      ensureConnected,
      refreshSessions,
      resolveRewindTarget,
      runtime,
      sendMessage,
    ],
  );

  const reportRewindError = useCallback((error) => {
    dispatch({ type: 'error', payload: { message: rewindErrorText(error) } });
  }, []);

  /** Rewind to (and including) a user message; put its text back in the composer. */
  const rewindMessage = useCallback(
    async (message) => {
      try {
        return await runRewind(message);
      } catch (error) {
        reportRewindError(error);
        return null;
      }
    },
    [reportRewindError, runRewind],
  );

  /** Rewind to a user message and resend it with edited text. */
  const editMessage = useCallback(
    async (message, text) => {
      const trimmed = String(text || '').trim();
      if (!trimmed) return null;
      try {
        return await runRewind(message, { resendText: trimmed });
      } catch (error) {
        reportRewindError(error);
        return null;
      }
    },
    [reportRewindError, runRewind],
  );

  /** Rewind to the user turn behind an assistant reply and resend it. */
  const regenerateMessage = useCallback(
    async (message) => {
      const messages = stateRef.current.messages;
      // 同一轮的用户消息和助手回复共享 turn_id；比按顺序回溯更稳
      // （同一毫秒生成的两条本地 id 可能相同）。
      let target = message.turn_id
        ? messages.find(
            (row) => row.role === 'user' && row.turn_id === message.turn_id,
          )
        : null;
      if (!target) {
        const index = messages.findIndex((row) => row.id === message.id);
        for (
          let i = (index === -1 ? messages.length : index) - 1;
          i >= 0;
          i -= 1
        ) {
          if (messages[i].role === 'user') {
            target = messages[i];
            break;
          }
        }
      }
      if (!target) {
        dispatch({
          type: 'error',
          payload: { message: '找不到这条回复对应的提问，无法重新生成' },
        });
        return null;
      }
      return editMessage(target, target.content);
    },
    [editMessage],
  );
  const sendLiveTurn = useCallback(
    async (text, voiceContext = '') => {
      const trimmed = String(text || '').trim();
      if (!trimmed) return;

      await ensureConnected();
      let liveSessionId = stateRef.current.liveSessionId;

      if (!liveSessionId) {
        const created = await createSession();
        liveSessionId = created.session_id;
      }

      dispatch({
        type: 'user.message',
        payload: { text: trimmed, attachments: [] },
      });

      if (modelSwitchRef.current) {
        await modelSwitchRef.current.catch(() => {});
      }
      const targetLiveId = stateRef.current.liveSessionId || liveSessionId;
      await runtime.prompt.submit(targetLiveId, trimmed, {
        surface: 'voice-live',
        voice_context: String(voiceContext || '').slice(0, 6000),
      });
      void refreshSessions();
    },
    [createSession, ensureConnected, refreshSessions, runtime],
  );

  const respondApproval = useCallback(
    async (choice) => {
      const liveSessionId = stateRef.current.liveSessionId;
      if (!liveSessionId) return;
      const approval = stateRef.current.approval;
      if (approval?.srq_id) {
        // Protocol-v7 path: answer the open server→client request frame.
        if (!runtime.answerServerRequest(approval.srq_id, { choice })) {
          dispatch({
            type: 'error',
            payload: { message: 'Gateway disconnected — approval not sent' },
          });
          return;
        }
      } else {
        // Replay fallback: only the queue snapshot exists, no live request.
        await runtime.prompt.respondApproval(liveSessionId, choice);
      }
      dispatch({ type: 'clear.prompt' });
    },
    [runtime],
  );

  const respondClarify = useCallback(
    async (answer, questionId) => {
      const liveSessionId = stateRef.current.liveSessionId;
      const clarify = stateRef.current.clarify;
      const requestId = clarify?.request_id;
      if (!liveSessionId || !requestId) return;

      if (clarify?.srq_id) {
        // Protocol-v7 path: answers ride the request frame; per-question
        // state updates in place until the last answer closes the request
        // with the full map (ClarifyResult.answers).
        if (clarify.batch && Array.isArray(clarify.questions)) {
          const questions = clarify.questions.map((question) =>
            question.qid === String(questionId)
              ? { ...question, answered: true, answer }
              : question,
          );
          dispatch({
            type: 'clarify.answer',
            payload: { questionId, answer },
          });
          if (questions.every((question) => question.answered)) {
            const answers = Object.fromEntries(
              questions.map((question) => [question.qid, question.answer]),
            );
            if (!runtime.answerServerRequest(clarify.srq_id, { answers })) {
              dispatch({
                type: 'error',
                payload: {
                  message: 'Gateway disconnected — clarify answers not sent',
                },
              });
              return undefined;
            }
            dispatch({ type: 'clear.prompt' });
          }
          return { remaining: [] };
        }
        // Single-question shape (not produced by current gateway builds, kept
        // for replay robustness): one answer closes the request.
        if (
          !runtime.answerServerRequest(clarify.srq_id, {
            answers: { [String(questionId || requestId)]: answer },
          })
        ) {
          dispatch({
            type: 'error',
            payload: {
              message: 'Gateway disconnected — clarify answer not sent',
            },
          });
          return undefined;
        }
        dispatch({ type: 'clear.prompt' });
        return { remaining: [] };
      }

      const result = await runtime.prompt.respondClarify(
        liveSessionId,
        requestId,
        answer,
        questionId,
      );

      if (questionId && clarify?.batch) {
        // Per-question lock: mark answered, keep the card until the batch
        // resolves (server reports an empty `remaining`).
        dispatch({
          type: 'clarify.answer',
          payload: { questionId, answer },
        });
        const remaining = result?.remaining;
        const allAnswered = Array.isArray(remaining)
          ? remaining.length === 0
          : (clarify.questions || []).every(
              (question) =>
                question.answered || question.qid === String(questionId),
            );
        if (allAnswered) dispatch({ type: 'clear.prompt' });
      } else {
        dispatch({ type: 'clear.prompt' });
      }
      return result;
    },
    [runtime],
  );

  const respondSecret = useCallback(
    async (kind, value) => {
      const liveSessionId = stateRef.current.liveSessionId;
      const promptState = stateRef.current[kind];
      if (!liveSessionId || !promptState?.request_id) return;
      if (promptState?.srq_id) {
        // Protocol-v7 path: the masked value rides the request frame.
        if (!runtime.answerServerRequest(promptState.srq_id, { value })) {
          dispatch({
            type: 'error',
            payload: { message: 'Gateway disconnected — value not sent' },
          });
          return;
        }
      } else {
        await runtime.prompt.respondSecret(
          liveSessionId,
          kind,
          promptState.request_id,
          value,
        );
      }
      dispatch({ type: 'clear.prompt' });
    },
    [runtime],
  );

  const renameSession = useCallback(
    async (sessionId, title) => {
      await renameSessionInList(sessionId, title);
      if (
        stateRef.current.storedSessionId === sessionId ||
        stateRef.current.liveSessionId === sessionId
      ) {
        dispatch({
          type: 'session.bound',
          payload: {
            liveSessionId: stateRef.current.liveSessionId,
            storedSessionId: stateRef.current.storedSessionId,
            title,
            model: stateRef.current.model,
          },
        });
      }
    },
    [renameSessionInList],
  );

  const removeSession = useCallback(
    async (sessionId) => {
      await removeSessionFromList(sessionId);
      if (
        stateRef.current.storedSessionId === sessionId ||
        stateRef.current.liveSessionId === sessionId
      ) {
        boundLiveIdRef.current = null;
        dispatch({ type: 'reset.session' });
        saveDraft('new', '');
        setDraft('');
      }
    },
    [removeSessionFromList],
  );

  const updateDraft = useCallback((value) => {
    setDraft(value);
    // Only persist drafts for bound sessions. Persisting an unbound "new"
    // draft is what made a sent message show up again in the next new chat.
    if (stateRef.current.storedSessionId) {
      saveDraft(stateRef.current.storedSessionId, value);
    }
  }, []);

  // Profile switch is a generation boundary: bump the generation, clear the
  // active session + pending model synchronously (before the swapped runtime's
  // events can land), then let the connection effect reconnect and reopen the
  // new profile's most recent session.
  const selectProfile = useCallback(
    (name) => {
      const next = name || '';
      if (next === profileName) return;
      const gen = ++profileGenRef.current;
      pendingResumeGenRef.current = gen;
      boundLiveIdRef.current = null;
      dispatch({ type: 'reset.session' });
      setPendingModel(null);
      saveDraft('new', '');
      setDraft('');
      setProfileName(next);
      savePanelState({ ...loadPanelState(), hermesProfile: next });
    },
    [profileName],
  );

  const profilesApi = useHermesProfiles({
    runtime,
    ready: state.connectionState === 'open',
  });

  const handleModelError = useCallback((error) => {
    dispatch({
      type: 'error',
      payload: { message: error?.message || 'Model operation failed' },
    });
  }, []);

  // Re-open the current stored session over WS to get a fresh live id. Used
  // when a reaped live agent makes `/model` fail with `session not found`.
  const rebindLiveSession = useCallback(async () => {
    const stored = stateRef.current.storedSessionId;
    if (!stored) return null;
    await ensureConnected();
    const result = await runtime.sessions.resume(stored);
    const liveSessionId = result?.session_id || null;
    if (!liveSessionId) return null;
    boundLiveIdRef.current = liveSessionId;
    dispatch({
      type: 'session.bound',
      payload: {
        liveSessionId,
        storedSessionId: result.stored_session_id || stored,
        title: result.info?.title || stateRef.current.title,
        model: result.info?.model,
      },
    });
    return liveSessionId;
  }, [ensureConnected, runtime]);

  const modelsApi = useHermesModels({
    runtime,
    currentModel: state.model,
    sessionId: state.liveSessionId,
    ready: state.connectionState === 'open',
    pendingModel,
    setPendingModel,
    rebindSession: rebindLiveSession,
    onError: handleModelError,
  });

  // Track the in-flight switch so sendMessage/sendLiveTurn can wait for it.
  const switchModel = useCallback(
    (model) => {
      const promise = modelsApi.switchModel(model);
      modelSwitchRef.current = promise;
      // `.then(success, failure)` 双路清理：此前只在 resolve 时清，reject 会
      // 把挂起的 promise 残留在 ref 里，之后所有 sendMessage 永久阻塞在
      // `await modelSwitchRef`。
      const clear = () => {
        if (modelSwitchRef.current === promise) modelSwitchRef.current = null;
      };
      promise.then(clear, clear);
      return promise;
    },
    [modelsApi],
  );

  return {
    state,
    dispatch,
    sessions: sessionsApi.sessions,
    sessionsLoading: sessionsApi.sessionsLoading,
    sessionsError: sessionsApi.sessionsError,
    pinnedIds: sessionsApi.pinnedIds,
    togglePin: sessionsApi.togglePin,
    searching: sessionsApi.searching,
    bootstrapError: connectionBootstrapError,
    draft,
    query: sessionsApi.query,
    setQuery: sessionsApi.setQuery,
    updateDraft,
    refreshSessions: sessionsApi.refreshSessions,
    createSession,
    resumeSession,
    sessionSwitchSeq,
    sendMessage,
    stageAttachment,
    sendLiveTurn,
    stop,
    rewindMessage,
    editMessage,
    regenerateMessage,
    rewindingId,
    respondApproval,
    respondClarify,
    respondSecret,
    renameSession,
    removeSession,
    runtime,
    profile,
    profiles: profilesApi.profiles,
    profilesLoading: profilesApi.loading,
    selectProfile,
    pendingModel,
    models: modelsApi.models,
    currentModel: modelsApi.currentModel,
    currentTier: modelsApi.currentTier,
    modelsLoading: modelsApi.loading,
    modelSwitching: modelsApi.switching,
    switchModel,
  };
}
