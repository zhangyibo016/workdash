/**
 * Pure reducer for Hermes structured chat events.
 *
 * Keeps live gateway session IDs separate from durable stored session IDs and
 * reconciles tool cards by stable tool_id.
 */

/** @typedef {'idle'|'connecting'|'open'|'closed'|'error'} ConnectionState */

/**
 * @returns {import('./chatTypes.js').ChatState}
 */
export function createInitialChatState() {
  return {
    connectionState: 'idle',
    liveSessionId: null,
    storedSessionId: null,
    // 乐观切换：用户点了侧边栏的某个会话，高亮立刻跟过去，不等网关绑定
    // （session.bound）落地 —— 网关忙时绑定会滞后几十秒，没有这一步的话
    // 高亮停在旧会话，侧边栏看起来像点不动。
    pendingSessionId: null,
    // 切换中：transcript 显示加载占位而不是上一个会话的残留内容。
    switching: false,
    title: '',
    model: '',
    running: false,
    interrupted: false,
    unknownOutcome: false,
    activeTurnId: null,
    messages: [],
    tools: [],
    activity: [],
    todos: [],
    artifacts: [],
    statusText: '',
    error: null,
    pendingPrompt: null,
    approval: null,
    clarify: null,
    sudo: null,
    secret: null,
    // Live gateway usage snapshot (session.usage ticks / message.complete).
    usage: null,
    // Live usage captured at resume; deltas above it count post-resume
    // activity on top of the cold REST row without double-counting history.
    usageBaseline: null,
    // Cold REST row (/api/sessions/:id) — fills cost/totals for resumed or
    // ended sessions where no live agent ticker exists.
    coldStats: null,
  };
}

function createTurnId() {
  return `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function appendActivity(state, entry) {
  const next = [
    ...state.activity,
    {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      ...entry,
    },
  ];
  // Keep the dock bounded.
  return next.slice(-80);
}

function upsertTool(tools, tool) {
  const index = tools.findIndex((item) => item.tool_id === tool.tool_id);
  if (index === -1) return [...tools, tool];
  const copy = tools.slice();
  copy[index] = { ...copy[index], ...tool };
  return copy;
}

function findStreamingAssistant(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === 'assistant' && message.streaming) return i;
  }
  return -1;
}

function ensureStreamingAssistant(messages, turnId = null) {
  const index = findStreamingAssistant(messages);
  if (index !== -1) {
    if (turnId && !messages[index].turn_id) {
      const copy = messages.slice();
      copy[index] = { ...copy[index], turn_id: turnId };
      return { messages: copy, index };
    }
    return { messages, index };
  }
  const next = [
    ...messages,
    {
      id: `assistant-${Date.now()}`,
      role: 'assistant',
      content: '',
      reasoning: '',
      streaming: true,
      interrupted: false,
      provisional: true,
      turn_id: turnId,
      timestamp: new Date().toISOString(),
    },
  ];
  return { messages: next, index: next.length - 1 };
}

function extractArtifactsFromTool(tool) {
  const artifacts = [];
  const candidates = [
    tool.result,
    tool.summary,
    tool.args_text,
    typeof tool.args === 'string' ? tool.args : JSON.stringify(tool.args || ''),
  ]
    .filter(Boolean)
    .join('\n');

  // Prefer explicit path-like references from write/edit style tools.
  const pathMatches = candidates.match(
    /(?:^|[\s"'`(=])((?:\/|[A-Za-z]:\\|\.\/)[^\s"'`)]+\.[A-Za-z0-9]{1,12})/g,
  );
  if (pathMatches) {
    for (const raw of pathMatches) {
      const path = raw.replace(/^[("'=\s]+/, '').replace(/[)"'`]+$/, '');
      if (path) {
        artifacts.push({
          path,
          tool_id: tool.tool_id,
          name: tool.name,
          at: new Date().toISOString(),
        });
      }
    }
  }

  if (
    tool.inline_diff &&
    typeof tool.inline_diff === 'object' &&
    tool.inline_diff.path
  ) {
    artifacts.push({
      path: String(tool.inline_diff.path),
      tool_id: tool.tool_id,
      name: tool.name,
      at: new Date().toISOString(),
      kind: 'diff',
    });
  }

  return artifacts;
}

function mergeArtifacts(existing, incoming) {
  const seen = new Set(existing.map((item) => item.path));
  const next = existing.slice();
  for (const item of incoming) {
    if (!item.path || seen.has(item.path)) continue;
    seen.add(item.path);
    next.push(item);
  }
  return next.slice(-50);
}

/**
 * Coerce REST (`content`) or gateway display (`text` / tool `context`) payloads.
 * @param {unknown} value
 */
function coerceHistoryText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.text) return part.text;
        if (part?.type === 'image_url') return '[image]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (value != null && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
  }
  if (value != null) return String(value);
  return '';
}

/**
 * Prefer the first non-empty reasoning variant from REST or gateway rows.
 * @param {object} message
 */
function extractHistoryReasoning(message) {
  for (const key of [
    'reasoning',
    'reasoning_content',
    'reasoning_details',
    'codex_reasoning_items',
  ]) {
    const value = message?.[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (Array.isArray(value) && value.length) {
      return value
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part?.text) return part.text;
          try {
            return JSON.stringify(part);
          } catch {
            return '';
          }
        })
        .filter(Boolean)
        .join('\n');
    }
    if (value && typeof value === 'object') {
      try {
        return JSON.stringify(value);
      } catch {
        // keep looking
      }
    }
  }
  return '';
}

/**
 * Normalize a single history message body/content.
 * Accepts REST `{content}` and gateway `{text}` / tool `{name,context}` shapes.
 * @param {object} message
 * @param {number} index
 */
function normalizeHistoryMessage(message, index) {
  const role = message.role || 'assistant';
  // Gateway session.resume projects display rows as `{ role, text }`.
  // REST /api/sessions/:id/messages uses `{ role, content }`.
  let content = coerceHistoryText(message.content);
  if (!content) content = coerceHistoryText(message.text);
  // Gateway tool rows expose args as `context` and often omit result text.
  if (!content && role === 'tool') {
    content = coerceHistoryText(message.context);
  }

  return {
    id: message.id || message.tool_call_id || `hist-${index}`,
    role,
    content,
    reasoning: extractHistoryReasoning(message),
    tool_name: message.tool_name || message.name,
    tool_call_id: message.tool_call_id,
    tool_calls: message.tool_calls,
    streaming: false,
    interrupted: false,
    provisional: false,
    timestamp: message.timestamp || message.created_at || null,
  };
}

/**
 * Normalize REST / RPC history messages into transcript rows with turn_ids.
 * @param {Array<object>} rawMessages
 */
export function normalizeHistoryMessages(rawMessages = []) {
  let turnId = null;
  return rawMessages.map((message, index) => {
    const normalized = normalizeHistoryMessage(message, index);
    if (normalized.role === 'user') {
      turnId = createTurnId();
    } else if (!turnId) {
      turnId = createTurnId();
    }
    return { ...normalized, turn_id: turnId };
  });
}

/**
 * Build history-derived tool cards from role:tool rows.
 * @param {Array<object>} normalizedMessages
 */
export function toolsFromNormalizedHistory(normalizedMessages = []) {
  /** @type {object[]} */
  const tools = [];
  for (const message of normalizedMessages) {
    if (message.role !== 'tool') continue;
    const toolId = message.tool_call_id || message.id;
    if (!toolId) continue;
    tools.push({
      tool_id: toolId,
      name: message.tool_name || 'tool',
      status: 'complete',
      result: message.content,
      turn_id: message.turn_id || null,
      from_history: true,
    });
  }
  return tools;
}

/**
 * Normalize a `clarify.request` payload (live event or resume replay) into UI
 * state. Single-question payloads keep the historical top-level shape;
 * batch payloads (`questions: [{qid, question, choices, multi_select}]`) get
 * a normalized `questions` array with per-question answer tracking.
 * @param {object} payload
 */
/**
 * Apply server-accepted per-question answers (batch-clarify replay) onto a
 * normalized clarify prompt.
 */
function applyLockedAnswers(clarify, answers) {
  if (!clarify?.batch || !answers || typeof answers !== 'object') {
    return clarify;
  }
  return {
    ...clarify,
    questions: clarify.questions.map((question) =>
      answers[question.qid] != null
        ? { ...question, answered: true, answer: String(answers[question.qid]) }
        : question,
    ),
  };
}

export function normalizeClarifyPrompt(payload = {}) {
  if (Array.isArray(payload.questions) && payload.questions.length > 0) {
    return {
      kind: 'clarify',
      batch: true,
      request_id: payload.request_id,
      questions: payload.questions.map((question, index) => ({
        qid: String(question?.qid ?? `q${index}`),
        question:
          typeof question?.question === 'string' ? question.question : '',
        choices: Array.isArray(question?.choices)
          ? question.choices.map((choice) => String(choice))
          : [],
        multi_select: Boolean(question?.multi_select),
        answered: false,
        answer: '',
      })),
    };
  }
  return {
    kind: 'clarify',
    batch: false,
    request_id: payload.request_id,
    question: typeof payload.question === 'string' ? payload.question : '',
    choices: Array.isArray(payload.choices)
      ? payload.choices.map((choice) => String(choice))
      : [],
    multi_select: Boolean(payload.multi_select),
  };
}

/**
 * @param {ReturnType<typeof createInitialChatState>} state
 * @param {{ type: string, payload?: any }} action
 */
export function chatReducer(state, action) {
  switch (action.type) {
    case 'connection': {
      return {
        ...state,
        connectionState: action.payload,
        // 注意：这里不再在 'open' 时清 error。WS 会周期性重连（'open' 事件
        // 频繁），若在此清 error，附件失败等真实报错会在落盘的同一瞬间被
        // 抹掉（批处理进同一次 commit），用户只能看到"发送卡住"而没有任何
        // 提示。error 的清除交给明确的用户动作：user.message / history.loaded /
        // session.bound / session.selecting。
        error:
          action.payload === 'error'
            ? state.error || 'Connection error'
            : state.error,
        activity:
          action.payload === 'closed' || action.payload === 'error'
            ? appendActivity(state, {
                kind: 'connection',
                text:
                  action.payload === 'error'
                    ? 'Gateway connection failed'
                    : 'Gateway disconnected — reconnecting…',
                level: action.payload === 'error' ? 'error' : 'warning',
              })
            : action.payload === 'open'
              ? appendActivity(state, {
                  kind: 'connection',
                  text: 'Gateway connected',
                  level: 'info',
                })
              : state.activity,
      };
    }

    case 'session.selecting': {
      const id = action.payload?.sessionId || null;
      // 点的就是当前会话：不需要乐观高亮，原地重载即可（内容保留，
      // 后台的 reconcile 完成后由 history.loaded 接管）。同时清掉可能在
      // 挂着的切换状态（用户在切换 B 的窗口里又点了 A）——否则
      // pendingSessionId/switching 残留，composer 永远禁用。
      if (!id || id === state.storedSessionId || id === state.liveSessionId) {
        return {
          ...state,
          error: null,
          pendingSessionId: null,
          switching: false,
        };
      }
      // 真正的切换：旧会话的内容立刻让位，绝不把上一个会话的消息
      // 伪装成新会话的 —— 目标会话的缓存快照（毫秒级）或服务端历史
      // 一到就由 history.loaded 填回来。在填回来之前显示加载占位。
      return {
        ...state,
        pendingSessionId: id,
        switching: true,
        error: null,
        messages: [],
        tools: [],
        running: false,
        activeTurnId: null,
        // 旧会话的阻塞式提问也一并让位：history.loaded 现在只在跨会话时清
        // 卡片，同会话重同步会保留，所以切换的第一时间就得清干净，否则另一
        // 个会话的问题卡片会挂在当前会话上。
        pendingPrompt: null,
        approval: null,
        clarify: null,
        sudo: null,
        secret: null,
      };
    }

    case 'session.selectFailed': {
      return {
        ...state,
        pendingSessionId: null,
        switching: false,
        // state.error 的既有约定是字符串（侧边栏、气泡都直接渲染它）。
        // 看门狗的"静默收尾"分支不传 message：只清状态，不上屏报错。
        error: action.payload?.message ?? 'Session switch failed',
      };
    }

    case 'session.bound': {
      const sessionChanged =
        action.payload.liveSessionId &&
        action.payload.liveSessionId !== state.liveSessionId;
      // 注意：这里不复位 switching。绑定成功 ≠ 内容到达 —— 无缓存的会话
      // 在绑定之后还要拉全量历史（大会话/网关忙时很久），提前复位会让
      // 空状态文案（"Ask Hermes anything"）冒充历史。switching 由
      // history.loaded（内容真正落地）或 selectFailed 负责复位。
      return {
        ...state,
        liveSessionId: action.payload.liveSessionId || null,
        storedSessionId:
          action.payload.storedSessionId ||
          action.payload.liveSessionId ||
          null,
        pendingSessionId: null,
        title: action.payload.title || state.title,
        model: action.payload.model || state.model,
        interrupted: false,
        error: null,
        // Fresh live session: stale usage from the previous session is gone.
        ...(sessionChanged
          ? {
              usage: null,
              usageBaseline: null,
              coldStats: null,
              // 绑定到了另一个 live 会话：它的提问卡片由紧随其后的 resume
              // 结果重新挂上（dispatchPendingPrompts），所以这里先把上一个
              // 会话的卡片丢掉 —— 覆盖 history.loaded 先落地、还没机会清的
              // 时序（两条链并行，谁先谁后不确定）。
              pendingPrompt: null,
              approval: null,
              clarify: null,
              sudo: null,
              secret: null,
            }
          : {}),
      };
    }

    case 'history.loaded': {
      let messages = normalizeHistoryMessages(action.payload.messages || []);
      if (action.payload.provisional) {
        messages = messages.map((message) => ({
          ...message,
          provisional: true,
        }));
      }
      // Prompt 卡片是 live 状态，不是转录内容：同一个会话的重同步必须留着
      // 它。此前这里无条件清空，于是「关掉网页时 AI 正在提问 → 重新打开进入
      // 会话」时问题卡片一闪就没：WS 链先把卡片挂回来，REST 链的权威同步
      // （以及 5s/15s/30s 的补齐重试）紧随其后落地并把它清掉，卡片里已经
      // 打好的答案也随组件卸载一起丢失。只有 payload 指向**另一个**会话时
      // 才是真正的切换，才丢卡片（乐观切换由 session.selecting / session.bound
      // 负责，见下）。
      const nextStoredId = action.payload.storedSessionId || null;
      const promptsBelongElsewhere = Boolean(
        nextStoredId &&
          state.storedSessionId &&
          nextStoredId !== state.storedSessionId,
      );
      return {
        ...state,
        messages,
        tools: toolsFromNormalizedHistory(messages),
        activeTurnId: null,
        running: false,
        interrupted: false,
        switching: false,
        // 内容已落地 = 切换事实上完成：清掉 pendingSessionId。此前只清
        // switching，而发送守卫看的是 pendingSessionId——session.bound 迟迟
        // 不来（网关忙）时 composer 会永久"还在加载中"、发送全被拒。
        ...(nextStoredId && state.pendingSessionId === nextStoredId
          ? { pendingSessionId: null }
          : {}),
        // 内容真正落地，"快照落后"之类的提示条随之作废 —— 不清的话用户
        // 看着补全后的完整历史还挂着一条过期的报错。
        error: null,
        ...(promptsBelongElsewhere
          ? {
              pendingPrompt: null,
              approval: null,
              clarify: null,
              sudo: null,
              secret: null,
            }
          : {}),
        title: action.payload.title || state.title,
        storedSessionId: nextStoredId || state.storedSessionId,
      };
    }

    case 'resume.live': {
      // `session.resume` carries the authoritative live-turn state (running /
      // status / inflight) in the RPC result — the gateway re-emits NO events
      // for a turn already in flight. Ignoring it rendered a mid-turn session
      // as idle history: switching away and back mid-generation looked frozen
      // (a waiting prompt emits nothing until answered). Applied after
      // history.loaded + prompt rehydration, so it must not clear prompt cards
      // and must not touch `switching` / `pendingSessionId`.
      // Idempotent: a later history.loaded (authoritative sync / stale retry)
      // resets running, so the hook re-applies this action — `from_resume`
      // rows are rebuilt, never duplicated.
      const payload = action.payload || {};
      const running = Boolean(payload.running);
      const status = payload.status || '';
      const inflight = payload.inflight || null;
      const failed = Boolean(inflight?.error);
      const autoContinue = Boolean(payload.auto_continue);
      const base = state.messages.filter((message) => !message.from_resume);

      // Anchor the live turn on its prompt so later deltas/tool events attach
      // to the right turn_id. Prefer the row matching inflight.user: a mid-turn
      // correction's user row must not steal the anchor from the original ask.
      const inflightUser = String(inflight?.user || '').trim();
      let anchorIndex = -1;
      for (let i = base.length - 1; i >= 0; i -= 1) {
        const message = base[i];
        if (message.role !== 'user') continue;
        if (anchorIndex === -1) anchorIndex = i;
        if (
          inflightUser &&
          String(message.content || '').trim() === inflightUser
        ) {
          anchorIndex = i;
          break;
        }
      }
      const turnId = anchorIndex >= 0 ? base[anchorIndex].turn_id : null;

      let messages = base;
      let covered = false;
      if (inflight && (running || failed)) {
        const snapshot = String(inflight.assistant || '');
        // Durable assistant rows of this turn may already cover a prefix of
        // the live snapshot (a DB flush raced the resume). Subtract the
        // covered prefix instead of painting it twice; without provenance,
        // rebuild the full snapshot text.
        let stored = '';
        for (let i = anchorIndex + 1; i < base.length; i += 1) {
          const message = base[i];
          if (message.role === 'assistant' && message.content) {
            stored += message.content;
          }
        }
        let content = snapshot;
        if (stored && snapshot.startsWith(stored)) {
          content = snapshot.slice(stored.length);
        } else if (stored && stored.startsWith(snapshot)) {
          content = '';
        }
        covered = Boolean(stored) && !content.trim();
        if (!covered && (content.trim() || failed)) {
          messages = [
            ...base,
            {
              id: `assistant-resume-${Date.now()}`,
              role: 'assistant',
              content,
              reasoning: '',
              streaming: !failed,
              interrupted: failed,
              // Live rows stay provisional: cache write-through persists only
              // canonical rows, and the next resume re-reads the durable tail.
              provisional: true,
              from_resume: true,
              turn_id: turnId,
              timestamp: new Date().toISOString(),
            },
          ];
        }
      }
      // Full coverage means the turn completed between the resume RPC and the
      // history fetch: do not resurrect `running` from the stale snapshot. A
      // waiting prompt is still live.
      const effectiveRunning =
        running && !(covered && !failed && status !== 'waiting');

      return {
        ...state,
        running: effectiveRunning,
        interrupted: failed,
        // resume 的服务端快照是对账权威来源：「结果未知」在此定终态。
        unknownOutcome: false,
        activeTurnId: effectiveRunning ? turnId : null,
        messages,
        error: failed ? String(inflight.error) : state.error,
        statusText: failed
          ? ''
          : status === 'waiting'
            ? 'Waiting for your response…'
            : autoContinue
              ? 'Resuming interrupted turn…'
              : effectiveRunning
                ? 'Working…'
                : '',
        ...(effectiveRunning
          ? {
              activity: appendActivity(state, {
                kind: 'status',
                text: 'Live turn restored from session state',
                level: 'info',
              }),
            }
          : {}),
      };
    }

    case 'user.message': {
      const turnId = createTurnId();
      return {
        ...state,
        running: true,
        interrupted: false,
        error: null,
        activeTurnId: turnId,
        messages: [
          ...state.messages,
          {
            id: `user-${Date.now()}`,
            role: 'user',
            content: action.payload.text,
            streaming: false,
            interrupted: false,
            provisional: true,
            turn_id: turnId,
            timestamp: new Date().toISOString(),
            attachments: action.payload.attachments || [],
          },
        ],
        activity: appendActivity(state, {
          kind: 'prompt',
          text: 'Prompt submitted',
          level: 'info',
        }),
      };
    }

    case 'event': {
      return reduceGatewayEvent(state, action.payload);
    }

    // 回滚/编辑：服务端 rewind 已经撤销了目标用户消息及其之后的所有行，
    // 本地要把同一段尾巴（消息 + 归属这些 turn 的工具卡片）一并移除。
    // 目标消息可能是 provisional（还没有 DB id），所以优先用 turn_id 定位。
    case 'messages.truncateFrom': {
      const targetId = action.payload?.messageId;
      const targetTurnId = action.payload?.turnId;
      // turn_id 是每条用户消息生成的唯一轮次键；id 只是兜底 —— 同一毫秒内
      // 连发两条消息时本地 id 可能相同（user-<Date.now()>），按 id 截断会把
      // 更早的轮次一起误删。
      let index = targetTurnId
        ? state.messages.findIndex(
            (message) => message.turn_id === targetTurnId,
          )
        : -1;
      if (index === -1) {
        index = state.messages.findIndex((message) => message.id === targetId);
      }
      if (index === -1) return state;
      const removedTurns = new Set(
        state.messages
          .slice(index)
          .map((message) => message.turn_id)
          .filter(Boolean),
      );
      return {
        ...state,
        messages: state.messages.slice(0, index),
        tools: state.tools.filter(
          (tool) => !tool.turn_id || !removedTurns.has(tool.turn_id),
        ),
        running: false,
        interrupted: false,
        activeTurnId: null,
        statusText: '',
      };
    }

    case 'mark.interrupted': {
      const messages = state.messages.map((message) =>
        message.streaming
          ? { ...message, streaming: false, interrupted: true }
          : message,
      );
      return {
        ...state,
        running: false,
        interrupted: true,
        messages,
        activity: appendActivity(state, {
          kind: 'status',
          text: 'Turn interrupted by disconnect — history rehydrated without event replay',
          level: 'warning',
        }),
      };
    }

    // 用户按 Stop：本地先落地，不等网关。两种「Stop 按了没反应」都出在这里：
    // 一是 socket 不在 open（重连中），RPC 直接发不出去；二是网关那侧已经没有
    // 进行中的 turn（例如刷新页面后回复其实早结束了），interrupt 返回 ok 但不会
    // 再发 message.complete，running 永远清不掉，按钮就一直停在 Stop。
    // 真正的回复若还在流，后续 delta 会把 running 重新置 true，不会掩盖实况。
    case 'turn.stopped': {
      const messages = state.messages.map((message) =>
        message.streaming
          ? { ...message, streaming: false, interrupted: true }
          : message,
      );
      return {
        ...state,
        running: false,
        interrupted: true,
        activeTurnId: null,
        statusText: '',
        messages,
        activity: appendActivity(state, {
          kind: 'status',
          text: 'Turn stopped',
          level: 'warning',
        }),
      };
    }

    case 'clear.prompt': {
      return {
        ...state,
        approval: null,
        clarify: null,
        sudo: null,
        secret: null,
        pendingPrompt: null,
      };
    }

    case 'clarify.answer': {
      const questionId = String(action.payload?.questionId ?? '');
      if (!state.clarify?.batch || !questionId) return state;
      return {
        ...state,
        clarify: {
          ...state.clarify,
          questions: state.clarify.questions.map((question) =>
            question.qid === questionId
              ? {
                  ...question,
                  answered: true,
                  answer: String(action.payload?.answer ?? ''),
                }
              : question,
          ),
        },
      };
    }

    case 'prompt.pending': {
      // Rehydrate prompts a detached client missed: `session.resume` replays
      // `pending_approval` / `pending_clarify` so the agent is never left
      // parked with no visible card.
      const { approval, clarify } = action.payload || {};
      const nextApproval = approval
        ? {
            choices: ['once', 'session', 'always', 'deny'],
            ...approval,
            kind: 'approval',
          }
        : null;
      let nextClarify = null;
      if (clarify) {
        nextClarify = applyLockedAnswers(
          normalizeClarifyPrompt(clarify),
          clarify.answers,
        );
      }
      return {
        ...state,
        approval: nextApproval || state.approval,
        clarify: nextClarify || state.clarify,
      };
    }

    // A protocol-v7 server→client request (`srq-*` frame) for a blocking
    // prompt. The card reuses the exact shapes the UI already renders; the
    // answer goes back over the same request frame (handled in the hook), so
    // the only reducer responsibility is stashing `srq_id` for cancellation
    // matching. The hook guarantees the params' session_id matches the live
    // session before dispatching this action.
    case 'serverRequest.prompt': {
      const request = action.payload?.request || {};
      const { id, method, params = {} } = request;
      const body = { ...params };
      delete body.session_id;
      switch (method) {
        case 'approval': {
          return {
            ...state,
            approval: {
              choices: ['once', 'session', 'always', 'deny'],
              ...body,
              kind: 'approval',
              srq_id: id,
            },
            activity: appendActivity(state, {
              kind: 'approval',
              text: 'Approval required',
              level: 'warning',
            }),
          };
        }
        case 'clarify': {
          const nextClarify = applyLockedAnswers(
            normalizeClarifyPrompt({ ...body, request_id: body.request_id || id }),
            body.answers,
          );
          return {
            ...state,
            clarify: { ...nextClarify, srq_id: id },
            activity: appendActivity(state, {
              kind: 'clarify',
              text: 'Clarification requested',
              level: 'warning',
            }),
          };
        }
        case 'sudo': {
          return {
            ...state,
            sudo: {
              request_id: body.request_id || id,
              prompt:
                body.prompt ||
                (body.command
                  ? `sudo password for: ${body.command}`
                  : 'Password required'),
              ...body,
              srq_id: id,
            },
          };
        }
        case 'secret': {
          return {
            ...state,
            secret: {
              request_id: body.request_id || id,
              prompt: body.prompt || 'Secret required',
              ...body,
              srq_id: id,
            },
          };
        }
        default:
          return state;
      }
    }

    case 'usage.set': {
      return { ...state, ...foldUsage(state, action.payload || null) };
    }

    case 'usage.baseline':
      return { ...state, usageBaseline: action.payload || null };

    case 'stats.cold':
      return { ...state, coldStats: action.payload || null };

    case 'reset.session': {
      return {
        ...createInitialChatState(),
        connectionState: state.connectionState,
      };
    }

    case 'send.unknown': {
      // 「结果未知」：submit 超时/连接中断，网关可能已在处理这条消息。
      // 不复位 running（复位会诱导用户重发造成重复）；由对账
      // （scheduleOutcomeReconcile / 重连 resume 的 inflight 快照）决定终态。
      const message = action.payload?.message || '发送结果未知';
      return {
        ...state,
        unknownOutcome: true,
        error: message,
        activity: appendActivity(state, {
          kind: 'error',
          text: message,
          level: 'error',
        }),
      };
    }

    case 'error': {
      // 应用侧错误（发送失败、附件读取失败等）走这里。注意 reduceGatewayEvent
      // 里也有一个 case 'error'——那处理网关推送的 error 事件，两者不冲突：
      // 网关事件统一从 case 'event' 进入。此前顶层缺这个 case，所有
      // dispatch({type:'error'}) 都是静默 no-op，用户只能看到"卡住"。
      const message = action.payload?.message || 'Hermes error';
      return {
        ...state,
        running: false,
        unknownOutcome: false,
        error: message,
        activity: appendActivity(state, {
          kind: 'error',
          text: message,
          level: 'error',
        }),
      };
    }

    default:
      return state;
  }
}

/**
 * Fold a new usage snapshot into state. If the snapshot's total dropped below
 * the resume baseline, the agent re-attached with fresh counters — rebase so
 * deltas count the new epoch instead of clamping to zero forever.
 */
function foldUsage(state, usage) {
  if (!usage) {
    return { usage: state.usage, usageBaseline: state.usageBaseline };
  }
  const baseline = state.usageBaseline;
  const rebased =
    baseline && (Number(usage.total) || 0) < (Number(baseline.total) || 0);
  return {
    usage,
    usageBaseline: rebased ? usage : baseline,
  };
}

function reduceGatewayEvent(state, event) {
  if (!event?.type) return state;

  // Ignore stale events from a previous live session after switch/reconnect.
  if (
    event.session_id &&
    state.liveSessionId &&
    event.session_id !== state.liveSessionId
  ) {
    return state;
  }

  const payload = event.payload || {};

  switch (event.type) {
    case 'gateway.ready':
      return state;

    case 'session.info': {
      return {
        ...state,
        title: payload.title || state.title,
        model: payload.model || state.model,
        running: Boolean(payload.running ?? state.running),
        todos: Array.isArray(payload.todos) ? payload.todos : state.todos,
        ...foldUsage(state, payload.usage || null),
      };
    }

    case 'session.usage': {
      // ~1/s live ticker while a turn runs (gateway _start_usage_ticker).
      return { ...state, ...foldUsage(state, payload.usage || null) };
    }

    case 'message.start': {
      const turnId = state.activeTurnId || createTurnId();
      const { messages } = ensureStreamingAssistant(state.messages, turnId);
      return {
        ...state,
        messages,
        activeTurnId: turnId,
        running: true,
        interrupted: false,
        // 新一轮回复开始 = 「结果未知」已解决（消息其实送达了）。
        unknownOutcome: false,
        error: null,
      };
    }

    case 'message.delta':
    case 'message.interim': {
      const turnId = state.activeTurnId || createTurnId();
      const ensured = ensureStreamingAssistant(state.messages, turnId);
      const messages = ensured.messages.slice();
      const current = messages[ensured.index];
      const nextText =
        event.type === 'message.interim' && payload.already_streamed
          ? payload.text || current.content
          : `${current.content || ''}${payload.text || ''}`;
      messages[ensured.index] = {
        ...current,
        content: nextText,
        streaming: true,
        turn_id: current.turn_id || turnId,
      };
      return {
        ...state,
        messages,
        activeTurnId: state.activeTurnId || turnId,
        running: true,
      };
    }

    case 'message.complete': {
      const turnId = state.activeTurnId || createTurnId();
      const ensured = ensureStreamingAssistant(state.messages, turnId);
      const messages = ensured.messages.slice();
      const current = messages[ensured.index];
      messages[ensured.index] = {
        ...current,
        content: payload.text ?? current.content,
        streaming: false,
        interrupted: payload.status === 'interrupted',
        turn_id: current.turn_id || turnId,
      };
      return {
        ...state,
        messages,
        running: false,
        interrupted: payload.status === 'interrupted',
        statusText: '',
        // Final per-turn authoritative snapshot (outlives the ticker).
        ...foldUsage(state, payload.usage || null),
      };
    }

    case 'thinking.delta':
    case 'reasoning.delta': {
      const turnId = state.activeTurnId || createTurnId();
      const ensured = ensureStreamingAssistant(state.messages, turnId);
      const messages = ensured.messages.slice();
      const current = messages[ensured.index];
      messages[ensured.index] = {
        ...current,
        reasoning: `${current.reasoning || ''}${payload.text || ''}`,
        streaming: true,
        turn_id: current.turn_id || turnId,
      };
      return {
        ...state,
        messages,
        activeTurnId: state.activeTurnId || turnId,
        running: true,
      };
    }

    case 'status.update': {
      const text = payload.text || payload.kind || 'Working…';
      // Keep statusText for the composer; avoid spamming the diagnostics dock.
      return {
        ...state,
        statusText: text,
      };
    }

    case 'tool.start':
    case 'tool.progress':
    case 'tool.generating':
    case 'tool.complete': {
      const toolId =
        payload.tool_id ||
        payload.toolCallId ||
        `${payload.name || 'tool'}-${Date.now()}`;
      const turnId =
        state.activeTurnId ||
        [...state.messages]
          .reverse()
          .find((message) => message.role === 'user' && message.turn_id)
          ?.turn_id ||
        createTurnId();
      const tool = {
        tool_id: toolId,
        name: payload.name || 'tool',
        status:
          event.type === 'tool.complete'
            ? payload.error
              ? 'error'
              : 'complete'
            : 'running',
        args: payload.args,
        args_text: payload.args_text || payload.context,
        result: payload.result_text || payload.result || payload.summary,
        summary: payload.summary,
        duration_s: payload.duration_s,
        error: payload.error,
        inline_diff: payload.inline_diff,
        turn_id: turnId,
      };
      const tools = upsertTool(state.tools, tool);
      const todos = Array.isArray(payload.todos) ? payload.todos : state.todos;
      const artifacts =
        event.type === 'tool.complete'
          ? mergeArtifacts(state.artifacts, extractArtifactsFromTool(tool))
          : state.artifacts;
      // Tool lifecycle belongs in the inline work trace, not the diagnostics dock.
      return {
        ...state,
        tools,
        todos,
        artifacts,
        activeTurnId: state.activeTurnId || turnId,
        running: event.type === 'tool.complete' ? state.running : true,
      };
    }

    case 'approval.request': {
      return {
        ...state,
        approval: {
          command: payload.command,
          choices: payload.choices || ['once', 'session', 'always', 'deny'],
          ...payload,
        },
        activity: appendActivity(state, {
          kind: 'approval',
          text: 'Approval required',
          level: 'warning',
        }),
      };
    }

    case 'clarify.request': {
      return {
        ...state,
        clarify: normalizeClarifyPrompt(payload),
        activity: appendActivity(state, {
          kind: 'clarify',
          text: 'Clarification requested',
          level: 'warning',
        }),
      };
    }

    case 'sudo.request': {
      return {
        ...state,
        sudo: {
          request_id: payload.request_id,
          prompt: payload.prompt || 'Password required',
          ...payload,
        },
      };
    }

    case 'secret.request': {
      return {
        ...state,
        secret: {
          request_id: payload.request_id,
          prompt: payload.prompt || 'Secret required',
          ...payload,
        },
      };
    }

    case 'clarify.expire':
    case 'approval.expire':
      return {
        ...state,
        approval: event.type.startsWith('approval') ? null : state.approval,
        clarify: event.type.startsWith('clarify') ? null : state.clarify,
      };

    case 'request.cancel': {
      // The gateway withdrew an open server→client request (timeout,
      // interrupt, resolved from another surface): tear down only the card
      // carrying that srq id.
      const cancelledId = payload.id;
      if (!cancelledId) return state;
      return {
        ...state,
        approval:
          state.approval?.srq_id === cancelledId ? null : state.approval,
        clarify:
          state.clarify?.srq_id === cancelledId ? null : state.clarify,
        sudo: state.sudo?.srq_id === cancelledId ? null : state.sudo,
        secret: state.secret?.srq_id === cancelledId ? null : state.secret,
      };
    }

    case 'sudo.expire':
      return { ...state, sudo: null };

    case 'secret.expire':
      return { ...state, secret: null };

    case 'background.complete': {
      return {
        ...state,
        activity: appendActivity(state, {
          kind: 'background',
          text: payload.text || payload.summary || 'Background task complete',
          level: payload.error ? 'error' : 'info',
        }),
      };
    }

    case 'error': {
      return {
        ...state,
        running: false,
        error: payload.message || 'Hermes error',
        activity: appendActivity(state, {
          kind: 'error',
          text: payload.message || 'Hermes error',
          level: 'error',
        }),
      };
    }

    default:
      return state;
  }
}
