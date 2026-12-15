import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  chatReducer,
  createInitialChatState,
  normalizeHistoryMessages,
  toolsFromNormalizedHistory,
} from './chatReducer.js';
import { buildSessionStats } from './sessionStats.js';
import { normalizePanelState } from './panelState.js';

describe('normalizeHistoryMessages', () => {
  it('marks REST/history rows as canonical (not provisional)', () => {
    const messages = normalizeHistoryMessages([
      { role: 'user', content: 'hi', id: 1 },
      { role: 'assistant', content: 'hello', id: 2 },
      { role: 'user', content: 'again' },
    ]);
    assert.equal(messages[0].provisional, false);
    assert.equal(messages[1].provisional, false);
    assert.equal(messages[2].provisional, false);
  });

  it('marks live user messages and streaming assistant rows as provisional', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1', storedSessionId: 'stored-s1' },
    });
    state = chatReducer(state, {
      type: 'user.message',
      payload: { text: 'go' },
    });
    assert.equal(state.messages[0].provisional, true);

    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 'live-s1',
        payload: { text: 'Hi' },
      },
    });
    assert.equal(state.messages[1].provisional, true);

    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.complete',
        session_id: 'live-s1',
        payload: { text: 'Hi there' },
      },
    });
    assert.equal(state.messages[1].provisional, true);
  });

  it('marks fallback history as provisional when requested', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'history.loaded',
      payload: {
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'yo' },
        ],
        provisional: true,
      },
    });
    assert.equal(state.messages[0].provisional, true);
    assert.equal(state.messages[1].provisional, true);
  });

  it('keeps roles, flattens array content, and assigns turn ids', () => {
    const messages = normalizeHistoryMessages([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'text', text: ' world' },
        ],
      },
      { role: 'user', content: 'again' },
      { role: 'assistant', content: 'ok' },
    ]);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[1].content, 'hello\n world');
    assert.equal(messages[1].streaming, false);
    assert.ok(messages[0].turn_id);
    assert.equal(messages[0].turn_id, messages[1].turn_id);
    assert.notEqual(messages[0].turn_id, messages[2].turn_id);
    assert.equal(messages[2].turn_id, messages[3].turn_id);
  });

  it('folds tool history rows into tool cards with the same turn id', () => {
    const messages = normalizeHistoryMessages([
      { role: 'user', content: 'do it' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', function: { name: 'write_file' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        tool_name: 'write_file',
        content: 'Wrote demo.md',
      },
      { role: 'assistant', content: 'Done' },
    ]);
    const tools = toolsFromNormalizedHistory(messages);
    assert.equal(tools.length, 1);
    assert.equal(tools[0].tool_id, 'c1');
    assert.equal(tools[0].turn_id, messages[0].turn_id);
  });

  it('accepts gateway session.resume {text} rows and tool name/context', () => {
    // Matches Hermes tui_gateway _history_to_messages / session.resume display shape.
    const messages = normalizeHistoryMessages([
      { role: 'user', text: 'hello' },
      {
        role: 'assistant',
        text: 'yo',
        reasoning: 'thoughts',
      },
      { role: 'tool', name: 'search', context: 'query=visa' },
      { role: 'assistant', text: 'Saved your note.' },
    ]);
    assert.equal(messages[0].content, 'hello');
    assert.equal(messages[1].content, 'yo');
    assert.equal(messages[1].reasoning, 'thoughts');
    assert.equal(messages[2].role, 'tool');
    assert.equal(messages[2].tool_name, 'search');
    assert.equal(messages[2].content, 'query=visa');
    assert.equal(messages[3].content, 'Saved your note.');
    assert.equal(messages[0].turn_id, messages[1].turn_id);
    assert.equal(messages[0].turn_id, messages[2].turn_id);
    assert.equal(messages[0].turn_id, messages[3].turn_id);

    const tools = toolsFromNormalizedHistory(messages);
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'search');
    assert.equal(tools[0].result, 'query=visa');
    assert.equal(tools[0].turn_id, messages[0].turn_id);
  });
});

describe('chatReducer', () => {
  it('binds live and stored session ids separately', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: {
        liveSessionId: 'live1234',
        storedSessionId: 'stored-abc',
        title: 'Demo',
      },
    });
    assert.equal(state.liveSessionId, 'live1234');
    assert.equal(state.storedSessionId, 'stored-abc');
    assert.equal(state.title, 'Demo');
  });

  it('streams deltas and completes assistant messages', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 's1', storedSessionId: 's1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 's1',
        payload: { text: 'Hel' },
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 's1',
        payload: { text: 'lo' },
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.complete',
        session_id: 's1',
        payload: { text: 'Hello' },
      },
    });
    assert.equal(state.messages.length, 1);
    assert.equal(state.messages[0].content, 'Hello');
    assert.equal(state.messages[0].streaming, false);
    assert.equal(state.running, false);
  });

  it('reconciles tools by tool_id, attaches turn ids, and collects artifacts', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 's1', storedSessionId: 's1' },
    });
    state = chatReducer(state, {
      type: 'user.message',
      payload: { text: 'write a note' },
    });
    const turnId = state.activeTurnId;
    assert.ok(turnId);
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'tool.start',
        session_id: 's1',
        payload: { tool_id: 't1', name: 'write_file' },
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'tool.complete',
        session_id: 's1',
        payload: {
          tool_id: 't1',
          name: 'write_file',
          result_text: 'Wrote ./notes/demo.md successfully',
          todos: [{ id: '1', content: 'Ship chat', status: 'pending' }],
        },
      },
    });
    assert.equal(state.tools.length, 1);
    assert.equal(state.tools[0].status, 'complete');
    assert.equal(state.tools[0].turn_id, turnId);
    assert.equal(state.todos[0].content, 'Ship chat');
    assert.ok(state.artifacts.some((item) => item.path.includes('demo.md')));
    // Tool events should not spam the diagnostics activity feed.
    assert.equal(
      state.activity.filter((item) => item.kind === 'tool').length,
      0,
    );
  });

  it('loads history tools instead of wiping them', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'history.loaded',
      payload: {
        storedSessionId: 'hist-1',
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'tool',
            tool_call_id: 'c9',
            tool_name: 'read_file',
            content: 'hello',
          },
          { role: 'assistant', content: 'done' },
        ],
      },
    });
    assert.equal(state.tools.length, 1);
    assert.equal(state.tools[0].tool_id, 'c9');
    assert.equal(state.tools[0].turn_id, state.messages[0].turn_id);
  });

  it('ignores stale events from other live sessions', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'current', storedSessionId: 'current' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 'old',
        payload: { text: 'stale' },
      },
    });
    assert.equal(state.messages.length, 0);
  });

  it('updates the canonical model from a session.info event', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: {
        liveSessionId: 'live-s1',
        storedSessionId: 's1',
        model: 'qwen3.8-flash',
      },
    });
    assert.equal(state.model, 'qwen3.8-flash');
    // A /model switch (via slash.exec) re-emits session.info with the new model.
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.info',
        session_id: 'live-s1',
        payload: { model: 'qwen3.7-plus' },
      },
    });
    assert.equal(state.model, 'qwen3.7-plus');
  });

  it('ignores a session.info model update from a stale session id', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: {
        liveSessionId: 'live-current',
        storedSessionId: 'cur',
        model: 'qwen3.8-flash',
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.info',
        session_id: 'live-old',
        payload: { model: 'gpt-5.2' },
      },
    });
    assert.equal(state.model, 'qwen3.8-flash');
  });

  it('marks interrupted turns after disconnect', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 's1', storedSessionId: 's1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 's1',
        payload: { text: 'partial' },
      },
    });
    state = chatReducer(state, { type: 'mark.interrupted' });
    assert.equal(state.interrupted, true);
    assert.equal(state.messages[0].interrupted, true);
    assert.equal(state.running, false);
  });

  it('clears running locally when the user presses Stop', () => {
    // 回归：Stop 依赖网关的 message.complete 才能清 running。socket 断了、
    // 或网关那侧 turn 已结束（interrupt 返回 ok 但不再发事件）时，界面会
    // 永久停在「AI 还在回复」，按钮按了没反应。
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 's1', storedSessionId: 's1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 's1',
        payload: { text: 'partial' },
      },
    });
    assert.equal(state.running, true);
    assert.equal(state.messages[0].streaming, true);

    state = chatReducer(state, { type: 'turn.stopped' });
    assert.equal(state.running, false);
    assert.equal(state.messages[0].streaming, false);
    assert.equal(state.messages[0].interrupted, true);
    assert.equal(state.activeTurnId, null);

    // A turn that is genuinely still streaming must resurface, not stay hidden.
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 's1',
        payload: { text: 'more' },
      },
    });
    assert.equal(state.running, true);
  });

  it('tracks connection recovery activity', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'connection', payload: 'closed' });
    state = chatReducer(state, { type: 'connection', payload: 'open' });
    assert.ok(state.activity.some((item) => /disconnected/i.test(item.text)));
    assert.ok(state.activity.some((item) => /connected/i.test(item.text)));
  });

  it('connection open does not wipe a real error', () => {
    // 回归：附件失败后 WS 重连的 'open' 事件曾把 error 同帧抹掉，
    // 用户只看到"发送卡住"而没有任何提示。
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'error',
      payload: { message: 'Message not sent — could not read attachment' },
    });
    state = chatReducer(state, { type: 'connection', payload: 'open' });
    assert.match(state.error, /Message not sent/);
  });
});

describe('top-level error action', () => {
  // 回归：case 'error' 曾只存在于 reduceGatewayEvent（网关事件分支），
  // 顶层的 dispatch({type:'error'}) 全部静默 no-op。
  it('sets state.error and stops running', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'user.message', payload: { text: 'hi' } });
    assert.equal(state.running, true);
    state = chatReducer(state, {
      type: 'error',
      payload: { message: 'Message not sent — could not read attachment: x.docx' },
    });
    assert.equal(state.running, false);
    assert.match(state.error, /Message not sent/);
    assert.ok(state.activity.some((item) => item.kind === 'error' && /Message not sent/.test(item.text)));
  });

  it('falls back to a generic message when payload is empty', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'error', payload: {} });
    assert.equal(state.error, 'Hermes error');
  });
});

describe('clarify prompts', () => {
  it('normalizes single-question clarify requests (live shape)', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'clarify.request',
        session_id: 's1',
        payload: {
          request_id: 'r1',
          question: 'Which format?',
          choices: ['md', 'pdf (Recommended)'],
        },
      },
    });
    assert.equal(state.clarify.batch, false);
    assert.equal(state.clarify.request_id, 'r1');
    assert.equal(state.clarify.question, 'Which format?');
    assert.deepEqual(state.clarify.choices, ['md', 'pdf (Recommended)']);
  });

  it('normalizes batch clarify requests with per-question state', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'clarify.request',
        session_id: 's1',
        payload: {
          request_id: 'rb',
          questions: [
            { qid: 'q0', question: 'Title?', choices: ['A', 'B'] },
            {
              qid: 'q1',
              question: 'Tags?',
              choices: ['x', 'y'],
              multi_select: true,
            },
          ],
        },
      },
    });
    assert.equal(state.clarify.batch, true);
    assert.equal(state.clarify.request_id, 'rb');
    assert.equal(state.clarify.questions.length, 2);
    assert.equal(state.clarify.questions[0].qid, 'q0');
    assert.deepEqual(state.clarify.questions[0].choices, ['A', 'B']);
    assert.equal(state.clarify.questions[1].multi_select, true);
    assert.equal(state.clarify.questions[0].answered, false);
  });

  it('marks batch questions answered via clarify.answer', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'clarify.request',
        session_id: 's1',
        payload: {
          request_id: 'rb',
          questions: [
            { qid: 'q0', question: 'Title?', choices: ['A'] },
            { qid: 'q1', question: 'Tags?', choices: ['x'] },
          ],
        },
      },
    });
    state = chatReducer(state, {
      type: 'clarify.answer',
      payload: { questionId: 'q0', answer: 'A' },
    });
    assert.equal(state.clarify.questions[0].answered, true);
    assert.equal(state.clarify.questions[0].answer, 'A');
    assert.equal(state.clarify.questions[1].answered, false);
  });

  it('rehydrates pending approval + clarify after resume (prompt.pending)', () => {
    let state = createInitialChatState();
    // history.loaded 早于 rehydration 落地也必须留着卡片（见下面那组
    // 「prompt 卡片 vs history.loaded 时序」的回归测试）。
    state = chatReducer(state, {
      type: 'history.loaded',
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    state = chatReducer(state, {
      type: 'prompt.pending',
      payload: {
        approval: { request_id: 'a1', command: 'rm -rf /tmp/x' },
        clarify: {
          request_id: 'rb',
          questions: [
            { qid: 'q0', question: 'Title?', choices: ['A', 'B'] },
            { qid: 'q1', question: 'Tags?', choices: ['x', 'y'] },
          ],
          answers: { q0: 'A' },
        },
      },
    });
    assert.equal(state.approval.request_id, 'a1');
    assert.equal(state.approval.command, 'rm -rf /tmp/x');
    assert.deepEqual(state.approval.choices, [
      'once',
      'session',
      'always',
      'deny',
    ]);
    assert.equal(state.clarify.batch, true);
    assert.equal(state.clarify.questions[0].answered, true);
    assert.equal(state.clarify.questions[0].answer, 'A');
    assert.equal(state.clarify.questions[1].answered, false);
  });

  it('rehydrates a single-question pending clarify', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'prompt.pending',
      payload: {
        clarify: { request_id: 'r1', question: 'Proceed?', choices: ['yes'] },
      },
    });
    assert.equal(state.clarify.batch, false);
    assert.equal(state.clarify.question, 'Proceed?');
    assert.equal(state.approval, null);
  });

  it('clear.prompt clears rehydrated prompts', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'prompt.pending',
      payload: { approval: { request_id: 'a1', command: 'ls' } },
    });
    state = chatReducer(state, { type: 'clear.prompt' });
    assert.equal(state.approval, null);
    assert.equal(state.clarify, null);
  });
});

describe('prompt 卡片 vs history.loaded 时序（重开会话时提问不应消失）', () => {
  const boundState = () =>
    chatReducer(createInitialChatState(), {
      type: 'session.bound',
      payload: {
        liveSessionId: 'live-s1',
        storedSessionId: 'stored-s1',
        title: 'T',
      },
    });

  const withClarify = () =>
    chatReducer(boundState(), {
      type: 'prompt.pending',
      payload: {
        clarify: {
          request_id: 'r1',
          question: 'Proceed?',
          choices: ['yes', 'no'],
        },
      },
    });

  const resync = (storedSessionId = 'stored-s1') => ({
    type: 'history.loaded',
    payload: {
      messages: [{ role: 'user', content: 'hi', id: 1 }],
      storedSessionId,
    },
  });

  it('权威同步晚于卡片 rehydration 落地时保留提问', () => {
    // 现场：AI 正在提问时关掉网页，重开后进入会话 —— WS 链把卡片挂回来，
    // REST 链的权威同步紧接着落地。修复前这里会把卡片清掉（一闪即消失）。
    let state = withClarify();
    state = chatReducer(state, resync());
    assert.equal(state.clarify?.question, 'Proceed?');
    assert.equal(state.running, false);
  });

  it('补齐重试（5s/15s/30s）反复重同步也保留提问', () => {
    let state = withClarify();
    for (let i = 0; i < 3; i += 1) state = chatReducer(state, resync());
    assert.equal(state.clarify?.question, 'Proceed?');
  });

  it('history.loaded 指向别的会话时仍然清掉卡片', () => {
    let state = withClarify();
    state = chatReducer(state, resync('stored-other'));
    assert.equal(state.clarify, null);
    assert.equal(state.storedSessionId, 'stored-other');
  });

  it('乐观切换（session.selecting）清掉上一个会话的卡片', () => {
    let state = withClarify();
    state = chatReducer(state, {
      type: 'session.selecting',
      payload: { sessionId: 'stored-s2' },
    });
    assert.equal(state.clarify, null);
    assert.equal(state.approval, null);
  });

  it('重新选中同一个会话不清卡片', () => {
    let state = withClarify();
    state = chatReducer(state, {
      type: 'session.selecting',
      payload: { sessionId: 'stored-s1' },
    });
    assert.equal(state.clarify?.question, 'Proceed?');
  });

  it('绑定到另一个 live 会话时清掉卡片', () => {
    let state = withClarify();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s2', storedSessionId: 'stored-s2' },
    });
    assert.equal(state.clarify, null);
  });

  it('绑定同一个 live 会话（重连）不清卡片', () => {
    let state = withClarify();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1', storedSessionId: 'stored-s1' },
    });
    assert.equal(state.clarify?.question, 'Proceed?');
  });

  it('srq 提问卡片跨重同步保留，且活动日志不重复追加', () => {
    let state = chatReducer(boundState(), {
      type: 'serverRequest.prompt',
      payload: {
        request: {
          id: 'srq-1',
          method: 'clarify',
          params: {
            session_id: 'live-s1',
            question: 'Which?',
            choices: ['a'],
          },
        },
      },
    });
    const activityBefore = state.activity.length;
    state = chatReducer(state, resync());
    assert.equal(state.clarify?.srq_id, 'srq-1');
    assert.equal(state.activity.length, activityBefore);
  });

  it('答完（clear.prompt）之后的重同步不会把提问复活', () => {
    let state = withClarify();
    state = chatReducer(state, { type: 'clear.prompt' });
    state = chatReducer(state, resync());
    state = chatReducer(state, resync());
    assert.equal(state.clarify, null);
  });
});

describe('server→client prompt requests (protocol v7)', () => {
  const serverRequest = (id, method, params) => ({
    type: 'serverRequest.prompt',
    payload: { request: { id, method, params } },
  });

  it('maps an approval request onto the approval card with its srq id', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-a1', 'approval', {
        session_id: 's1',
        request_id: 'qa1',
        command: 'ssh alex@example.com',
        choices: ['once', 'session', 'always', 'deny'],
      }),
    );
    assert.equal(state.approval.srq_id, 'srq-a1');
    assert.equal(state.approval.request_id, 'qa1');
    assert.equal(state.approval.command, 'ssh alex@example.com');
    assert.equal(state.approval.session_id, undefined);
    assert.equal(state.approval.kind, 'approval');
    assert.equal(
      state.activity.some((entry) => entry.kind === 'approval'),
      true,
    );
  });

  it('maps a batch clarify request and restores locked answers', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-c1', 'clarify', {
        session_id: 's1',
        questions: [
          { qid: 'q0', question: 'Title?', choices: ['A', 'B'] },
          { qid: 'q1', question: 'Tags?' },
        ],
        answers: { q0: 'A' },
      }),
    );
    assert.equal(state.clarify.srq_id, 'srq-c1');
    assert.equal(state.clarify.batch, true);
    assert.equal(state.clarify.questions[0].answered, true);
    assert.equal(state.clarify.questions[0].answer, 'A');
    assert.equal(state.clarify.questions[1].answered, false);
  });

  it('maps sudo and secret requests onto the secret cards', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-s1', 'sudo', {
        session_id: 's1',
        command: 'systemctl restart nginx',
      }),
    );
    assert.equal(state.sudo.srq_id, 'srq-s1');
    assert.match(state.sudo.prompt, /systemctl restart nginx/);

    state = chatReducer(
      state,
      serverRequest('srq-s2', 'secret', {
        session_id: 's1',
        env_var: 'API_KEY',
        prompt: 'Provide the API key',
      }),
    );
    assert.equal(state.secret.srq_id, 'srq-s2');
    assert.equal(state.secret.prompt, 'Provide the API key');
    assert.equal(state.sudo.srq_id, 'srq-s1');
  });

  it('ignores unknown request methods without touching state', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-x1', 'tour', { session_id: 's1', action: 'start' }),
    );
    assert.equal(state.approval, null);
    assert.equal(state.clarify, null);
    assert.equal(state.sudo, null);
    assert.equal(state.secret, null);
  });

  it('request.cancel clears only the card carrying that srq id', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-a1', 'approval', {
        session_id: 's1',
        command: 'ls',
      }),
    );
    state = chatReducer(
      state,
      serverRequest('srq-s2', 'secret', {
        session_id: 's1',
        env_var: 'API_KEY',
        prompt: 'Key?',
      }),
    );
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'request.cancel',
        payload: { id: 'srq-a1', method: 'approval', reason: 'timeout' },
      },
    });
    assert.equal(state.approval, null);
    assert.equal(state.secret.srq_id, 'srq-s2');

    // A cancel for an unrelated id leaves the card alone.
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'request.cancel',
        payload: { id: 'srq-other', method: 'secret', reason: 'resolved' },
      },
    });
    assert.equal(state.secret.srq_id, 'srq-s2');
  });

  it('session-scoped server requests feed the streaming turn state', () => {
    // The request arrives mid-turn: the hook dispatches the card while the
    // agent is still running, and the card must not flip `running` off.
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 's1', storedSessionId: 's1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: { type: 'message.start', session_id: 's1', payload: {} },
    });
    state = chatReducer(
      state,
      serverRequest('srq-a1', 'approval', { session_id: 's1', command: 'ls' }),
    );
    assert.equal(state.running, true);
    assert.equal(state.approval.srq_id, 'srq-a1');
  });
});

describe('normalizePanelState', () => {
  it('clamps widths and validates tabs', () => {
    const state = normalizePanelState({
      sessionsWidth: 10,
      workspaceWidth: 9999,
      workspaceTab: 'nope',
      activityHeight: 12,
    });
    assert.equal(state.sessionsWidth, 200);
    assert.equal(state.workspaceWidth, 520);
    assert.equal(state.workspaceTab, 'files');
    assert.equal(state.activityHeight, 96);
  });

  it('defaults activity dock closed for new users', () => {
    const state = normalizePanelState({});
    assert.equal(state.activityOpen, false);
  });

  it('defaults session stats open and preserves the toggle', () => {
    assert.equal(normalizePanelState({}).statsOpen, true);
    assert.equal(normalizePanelState({ statsOpen: false }).statsOpen, false);
  });
});

describe('session usage stats', () => {
  const usage = { model: 'qwen3.8-flash', input: 100, output: 50, total: 150, calls: 2 };

  it('captures usage from session.info, session.usage ticks, and message.complete', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1', storedSessionId: 'stored-s1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.usage',
        session_id: 'live-s1',
        payload: { usage },
      },
    });
    assert.equal(state.usage.total, 150);

    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.info',
        session_id: 'live-s1',
        payload: { usage: { ...usage, total: 200 } },
      },
    });
    assert.equal(state.usage.total, 200);

    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.complete',
        session_id: 'live-s1',
        payload: { text: 'done', usage: { ...usage, total: 300 } },
      },
    });
    assert.equal(state.usage.total, 300);
  });

  it('ignores usage ticks from a stale session', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s2' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.usage',
        session_id: 'live-s1',
        payload: { usage },
      },
    });
    assert.equal(state.usage, null);
  });

  it('resets usage and cold stats when the live session changes', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'usage.set',
      payload: usage,
    });
    state = chatReducer(state, {
      type: 'stats.cold',
      payload: { message_count: 4, estimated_cost_usd: 0.01 },
    });
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-next' },
    });
    assert.equal(state.usage, null);
    assert.equal(state.coldStats, null);
  });

  it('keeps usage across a rename rebind (same session)', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1' },
    });
    state = chatReducer(state, { type: 'usage.set', payload: usage });
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1', title: 'Renamed' },
    });
    assert.equal(state.usage.total, 150);
  });
});

describe('buildSessionStats', () => {
  const cold = {
    input_tokens: 90,
    output_tokens: 13299,
    reasoning_tokens: 6582,
    cache_read_tokens: 816729,
    cache_write_tokens: 82447,
    api_call_count: 15,
    message_count: 43,
    tool_call_count: 27,
    estimated_cost_usd: 0.05,
  };

  it('historical session: cold row alone fills tokens, cache, counts, cost', () => {
    const stats = buildSessionStats(null, cold, null);
    assert.equal(stats.total, 19971);
    assert.equal(stats.calls, 15);
    assert.equal(stats.cacheHitPct, 91);
    assert.equal(stats.cacheRead, 816729);
    assert.equal(stats.messageCount, 43);
    assert.equal(stats.estimatedCost, 0.05);
  });

  it('zero live snapshot never masks cold totals', () => {
    const zeros = { input: 0, output: 0, reasoning: 0, total: 0, calls: 0 };
    const stats = buildSessionStats(zeros, cold, zeros);
    assert.equal(stats.input, 90);
    assert.equal(stats.output, 13299);
    assert.equal(stats.calls, 15);
  });

  it('baseline delta stacks live activity on top of cold history', () => {
    const baseline = { input: 0, output: 0, reasoning: 0, calls: 0 };
    const live = { input: 500, output: 800, reasoning: 200, calls: 2 };
    const stats = buildSessionStats(live, cold, baseline);
    assert.equal(stats.input, 590);
    assert.equal(stats.output, 14099);
    assert.equal(stats.reasoning, 6782);
    assert.equal(stats.calls, 17);
  });

  it('fresh session (no cold row) shows live values directly', () => {
    const live = { input: 500, output: 800, total: 1300, calls: 1 };
    const stats = buildSessionStats(live, null, null);
    assert.equal(stats.input, 500);
    assert.equal(stats.total, 1300);
    assert.equal(stats.calls, 1);
  });

  it('falls back to live cache_hit_pct when cold cache data is absent', () => {
    const stats = buildSessionStats(
      { cache_hit_pct: 55 },
      { input_tokens: 10 },
      null,
    );
    assert.equal(stats.cacheHitPct, 55);
  });

  it('live-only fields (context, latency) ignore cold rows', () => {
    const stats = buildSessionStats(
      { context_used: 1000, context_max: 8000, context_percent: 12, avg_tps: 42 },
      cold,
      null,
    );
    assert.equal(stats.contextUsed, 1000);
    assert.equal(stats.contextMax, 8000);
    assert.equal(stats.avgTps, 42);
  });
});

describe('usage baseline', () => {
  it('captures the resume baseline alongside the live snapshot', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'usage.baseline', payload: { total: 100 } });
    state = chatReducer(state, { type: 'usage.set', payload: { total: 150 } });
    assert.equal(state.usageBaseline.total, 100);
    assert.equal(state.usage.total, 150);
  });

  it('rebases when counters restart below the baseline (agent re-attach)', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'usage.baseline', payload: { total: 100 } });
    state = chatReducer(state, { type: 'event', payload: {
      type: 'session.usage', session_id: 'live-s1', payload: { usage: { total: 30 } },
    } });
    assert.equal(state.usageBaseline.total, 30);
    assert.equal(state.usage.total, 30);
  });

  it('keeps the baseline while counters grow above it', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'usage.baseline', payload: { total: 100 } });
    state = chatReducer(state, { type: 'event', payload: {
      type: 'session.usage', session_id: 'live-s1', payload: { usage: { total: 140 } },
    } });
    assert.equal(state.usageBaseline.total, 100);
    assert.equal(state.usage.total, 140);
  });

  it('resets baseline on session switch and ignores stale-session ticks', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1' },
    });
    state = chatReducer(state, { type: 'usage.baseline', payload: { total: 100 } });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.usage',
        session_id: 'stale',
        payload: { usage: { total: 999 } },
      },
    });
    assert.equal(state.usage, null);
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-next' },
    });
    assert.equal(state.usageBaseline, null);
    assert.equal(state.usage, null);
  });
});

describe('resume.live (authoritative live state from session.resume)', () => {
  // The gateway re-emits no events for a turn already in flight: running /
  // status / inflight travel in the resume RPC result. history.loaded resets
  // running=false, so resume.live must restore the live turn afterwards.
  const resumedHistory = (extra = []) => ({
    type: 'history.loaded',
    payload: {
      messages: [{ role: 'user', content: 'write the email' }, ...extra],
    },
  });

  it('restores a running turn and rebuilds the streaming bubble', () => {
    let state = createInitialChatState();
    state = chatReducer(state, resumedHistory());
    state = chatReducer(state, {
      type: 'resume.live',
      payload: {
        running: true,
        status: 'working',
        inflight: {
          assistant: 'Drafting the email',
          streaming: true,
          user: 'write the email',
        },
      },
    });
    assert.equal(state.running, true);
    assert.equal(state.statusText, 'Working…');
    assert.equal(state.messages.length, 2);
    const bubble = state.messages[1];
    assert.equal(bubble.content, 'Drafting the email');
    assert.equal(bubble.streaming, true);
    assert.equal(bubble.provisional, true);
    assert.equal(bubble.turn_id, state.messages[0].turn_id);
    assert.equal(state.activeTurnId, state.messages[0].turn_id);

    // Subsequent deltas append to the rebuilt bubble, not a second one.
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 's1',
        payload: { text: ' for you' },
      },
    });
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1].content, 'Drafting the email for you');
  });

  it('shows waiting status while a clarify prompt blocks the turn', () => {
    let state = createInitialChatState();
    state = chatReducer(state, resumedHistory());
    state = chatReducer(state, {
      type: 'serverRequest.prompt',
      payload: {
        request: {
          id: 'srq-c1',
          method: 'clarify',
          params: {
            session_id: 's1',
            questions: [{ qid: 'q0', question: 'Recipient?', choices: [] }],
          },
        },
      },
    });
    state = chatReducer(state, {
      type: 'resume.live',
      payload: {
        running: true,
        status: 'waiting',
        inflight: { assistant: '', streaming: true, user: 'write the email' },
      },
    });
    assert.equal(state.running, true);
    assert.equal(state.statusText, 'Waiting for your response…');
    // The rehydrated prompt card must survive resume.live.
    assert.equal(state.clarify.srq_id, 'srq-c1');
    // No empty assistant bubble for a turn that has not streamed text yet.
    assert.equal(state.messages.length, 1);
  });

  it('rebuilds a retained failed turn as an interrupted bubble with the error', () => {
    let state = createInitialChatState();
    state = chatReducer(state, resumedHistory());
    state = chatReducer(state, {
      type: 'resume.live',
      payload: {
        running: false,
        status: 'idle',
        inflight: {
          assistant: 'Partial draft',
          streaming: false,
          user: 'write the email',
          error: 'HTTP 401: invalid_api_key',
          status: 'error',
          recoverable: true,
        },
      },
    });
    assert.equal(state.running, false);
    assert.equal(state.error, 'HTTP 401: invalid_api_key');
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1].content, 'Partial draft');
    assert.equal(state.messages[1].streaming, false);
    assert.equal(state.messages[1].interrupted, true);
    assert.equal(state.messages[1].provisional, true);
  });

  it('leaves an idle resume idle with no extra bubbles', () => {
    let state = createInitialChatState();
    state = chatReducer(state, resumedHistory([
      { role: 'assistant', content: 'Done.' },
    ]));
    state = chatReducer(state, {
      type: 'resume.live',
      payload: { running: false, status: 'idle', inflight: null },
    });
    assert.equal(state.running, false);
    assert.equal(state.statusText, '');
    assert.equal(state.messages.length, 2);
    assert.equal(state.activeTurnId, null);
  });

  it('subtracts the durable prefix instead of duplicating flushed text', () => {
    let state = createInitialChatState();
    state = chatReducer(state, resumedHistory([
      { role: 'assistant', content: 'Drafting the' },
    ]));
    state = chatReducer(state, {
      type: 'resume.live',
      payload: {
        running: true,
        status: 'working',
        inflight: {
          assistant: 'Drafting the email body',
          streaming: true,
          user: 'write the email',
        },
      },
    });
    // One bubble carrying the unflushed remainder, not a second full copy.
    assert.equal(state.messages.length, 3);
    assert.equal(state.messages[2].content, ' email body');
    assert.equal(state.messages[2].streaming, true);
    assert.equal(state.messages[2].turn_id, state.messages[0].turn_id);
  });

  it('does not resurrect running when history already covers the reply', () => {
    // The turn completed between the resume RPC and the history fetch: its
    // message.complete already landed, so the stale running=true must not
    // freeze the composer.
    let state = createInitialChatState();
    state = chatReducer(state, resumedHistory([
      { role: 'assistant', content: 'Full final reply' },
    ]));
    state = chatReducer(state, {
      type: 'resume.live',
      payload: {
        running: true,
        status: 'working',
        inflight: {
          assistant: 'Full final reply',
          streaming: true,
          user: 'write the email',
        },
      },
    });
    assert.equal(state.running, false);
    assert.equal(state.messages.length, 2);
    assert.equal(state.statusText, '');
  });

  it('announces a scheduled auto-continue on a cold resume', () => {
    let state = createInitialChatState();
    state = chatReducer(state, resumedHistory());
    state = chatReducer(state, {
      type: 'resume.live',
      payload: {
        running: false,
        status: 'idle',
        inflight: null,
        auto_continue: { attempt: 1, interrupted_at: 1764000000 },
      },
    });
    assert.equal(state.statusText, 'Resuming interrupted turn…');
    assert.equal(state.running, false);
  });

  it('is idempotent when re-applied after a resync history.loaded', () => {
    let state = createInitialChatState();
    state = chatReducer(state, resumedHistory());
    const live = {
      type: 'resume.live',
      payload: {
        running: true,
        status: 'working',
        inflight: {
          assistant: 'Drafting the email',
          streaming: true,
          user: 'write the email',
        },
      },
    };
    state = chatReducer(state, live);
    state = chatReducer(state, live);
    // Re-applied without an intervening history reset: still one bubble.
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1].content, 'Drafting the email');

    // A later authoritative history.loaded wipes running; re-applying restores
    // it (the hook does this after every history.loaded during a resume).
    state = chatReducer(state, resumedHistory());
    state = chatReducer(state, live);
    assert.equal(state.running, true);
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1].content, 'Drafting the email');
  });

  it('keeps the optimistic switch overlay untouched', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.selecting',
      payload: { sessionId: 'stored-s2' },
    });
    assert.equal(state.switching, true);
    state = chatReducer(state, {
      type: 'resume.live',
      payload: { running: true, status: 'working', inflight: null },
    });
    // resume.live must not clear the switch state or the pending highlight;
    // the authoritative history.loaded / session.bound owns those.
    assert.equal(state.pendingSessionId, 'stored-s2');
    assert.equal(state.switching, true);
  });
});

describe('messages.truncateFrom (rewind / edit)', () => {
  function seeded() {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1', storedSessionId: 'stored-s1' },
    });
    state = chatReducer(state, {
      type: 'user.message',
      payload: { text: 'first turn' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'tool.start',
        session_id: 'live-s1',
        payload: { tool_id: 'tool-1', name: 'read' },
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.complete',
        session_id: 'live-s1',
        payload: { text: 'first answer' },
      },
    });
    state = chatReducer(state, {
      type: 'user.message',
      payload: { text: 'second turn' },
    });
    return state;
  }

  it('drops the target user message and every later row (and its tools)', () => {
    const state = seeded();
    const target = state.messages.find(
      (message) => message.content === 'second turn',
    );
    const next = chatReducer(state, {
      type: 'messages.truncateFrom',
      payload: { messageId: target.id, turnId: target.turn_id },
    });
    assert.deepEqual(
      next.messages.map((message) => message.content),
      ['first turn', 'first answer'],
    );
    assert.equal(next.running, false);
    assert.equal(next.activeTurnId, null);
    // The second turn never produced tools, but the first turn's tool stays.
    assert.equal(next.tools.length, 1);
    assert.equal(next.tools[0].tool_id, 'tool-1');
  });

  it('drops earlier turns and their tool cards when truncating an earlier turn', () => {
    const state = seeded();
    const first = state.messages.find(
      (message) => message.content === 'first turn',
    );
    const next = chatReducer(state, {
      type: 'messages.truncateFrom',
      payload: { messageId: first.id, turnId: first.turn_id },
    });
    assert.equal(next.messages.length, 0);
    assert.equal(next.tools.length, 0);
  });

  it('is a no-op for an unknown message id', () => {
    const state = seeded();
    const next = chatReducer(state, {
      type: 'messages.truncateFrom',
      payload: { messageId: 'nope' },
    });
    assert.equal(next, state);
  });
});
