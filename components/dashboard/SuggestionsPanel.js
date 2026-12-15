'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';

/**
 * components/dashboard/SuggestionsPanel.js — 工作台首页的「建议」面板。
 *
 * 版面不是固定栏目：服务端给什么块就渲染什么块，每块自带 span（1~4 列），
 * 也可以一块都没有。所有数字/时间/链接都来自服务端的候选对象，模型只负责
 * 挑哪几条、怎么排、怎么写那句话。
 */

const REFRESH_COOLDOWN_MS = 20 * 1000;

function SuggestionsPanel() {
  const [state, setState] = useState({
    loading: true,
    data: null,
    error: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [cooling, setCooling] = useState(false);
  const [feedback, setFeedback] = useState({});
  // 右键菜单：{x, y, title, candidateIds}
  const [menu, setMenu] = useState(null);
  const aliveRef = useRef(true);
  const cooldownTimer = useRef(null);

  useEffect(() => () => clearTimeout(cooldownTimer.current), []);

  // 右键菜单：点别处 / Esc 关闭。
  useEffect(() => {
    if (!menu) return undefined;
    const close = () => setMenu(null);
    const onKey = (event) => {
      if (event.key === 'Escape') setMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('contextmenu', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('contextmenu', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const load = useCallback(async ({ force = false, quiet = false } = {}) => {
    if (!quiet) setRefreshing(true);
    try {
      const response = await fetch(
        `/api/dashboard/suggestions${force ? '?force=1' : ''}`,
        { cache: 'no-store' },
      );
      const data = await response.json();
      if (!aliveRef.current) return;
      if (!response.ok || !data?.ok)
        throw new Error(data?.error || String(response.status));
      setState({ loading: false, data, error: false });
      if (force) {
        setCooling(true);
        clearTimeout(cooldownTimer.current);
        cooldownTimer.current = setTimeout(() => {
          if (aliveRef.current) setCooling(false);
        }, REFRESH_COOLDOWN_MS);
      }
    } catch {
      if (!aliveRef.current) return;
      setState((prev) => ({ loading: false, data: prev.data, error: true }));
    } finally {
      if (aliveRef.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    load();
    return () => {
      aliveRef.current = false;
    };
  }, [load]);

  const board = state.data;
  const blocks = Array.isArray(board?.blocks) ? board.blocks : [];
  const candidatesById = useMemo(() => {
    const map = new Map();
    for (const candidate of board?.candidates || [])
      map.set(candidate.id, candidate);
    return map;
  }, [board]);

  const sendFeedback = useCallback(async (block, verdict) => {
    const ids = Array.isArray(block?.candidates) ? block.candidates : [];
    if (ids.length === 0) return;
    setFeedback((prev) => ({ ...prev, [block.id]: verdict }));
    try {
      const response = await fetch('/api/dashboard/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ candidateIds: ids, verdict, blockId: block.id }),
      });
      const payload = await response.json();
      if (aliveRef.current && payload?.ok && payload.board) {
        setState({ loading: false, data: payload.board, error: false });
      }
    } catch {
      if (aliveRef.current) {
        setFeedback((prev) => {
          const next = { ...prev };
          delete next[block.id];
          return next;
        });
      }
    }
  }, []);

  /** 右键单条建议 → 「不再显示」：该候选永久隐藏（可 reset 恢复）。 */
  const hideCandidates = useCallback(async (candidateIds) => {
    if (!candidateIds?.length) return;
    try {
      const response = await fetch('/api/dashboard/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ candidateIds, verdict: 'hide' }),
      });
      const payload = await response.json();
      if (aliveRef.current && payload?.ok && payload.board) {
        setState({ loading: false, data: payload.board, error: false });
      }
    } catch {
      /* 静默失败：下次刷新还能看到 */
    }
  }, []);

  /**
   * 右键建议 → 「不再显示」。stopPropagation 必须有：否则右键事件会冒泡到
   * window 的 contextmenu 关闭监听器，菜单刚开就被关掉（二次右击必现）。
   * @param {MouseEvent} event
   * @param {{title: string, candidates: Array<{id: string, title: string}>}} target
   */
  const openHideMenu = useCallback((event, target) => {
    event.preventDefault();
    event.stopPropagation();
    if (!target?.candidates?.length) return;
    setMenu({
      x: Math.min(event.clientX, window.innerWidth - 200),
      y: Math.min(event.clientY, window.innerHeight - 80),
      title: target.title,
      candidates: target.candidates,
    });
  }, []);

  return (
    <section className="hud-panel flex flex-col p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border)] pb-2">
        <div className="flex items-baseline gap-2">
          <h2 className="hud-label text-[var(--text-secondary)]">建议</h2>
          <ModeChip board={board} />
        </div>
        <div className="flex items-center gap-3">
          {board?.refreshedAt ? (
            <span className="hud-mono text-[0.625rem] text-[var(--text-tertiary)]">
              {formatClock(board.refreshedAt)}
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => load({ force: true })}
            disabled={refreshing || cooling}
            className="hud-mono rounded-md border border-[var(--border)] px-2 py-0.5 text-[0.625rem] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--accent)] disabled:opacity-40"
            title={cooling ? '刚刷新过，稍等一下' : '重新生成一屏建议'}
          >
            {refreshing ? '生成中…' : cooling ? '稍后' : '刷新'}
          </button>
        </div>
      </header>

      {state.loading && !board ? (
        <div className="mt-3 space-y-2">
          {[0, 1, 2].map((index) => (
            <div
              key={index}
              className="animate-pulse rounded-lg border border-[var(--border)] bg-[var(--bg-tertiary)]/40 px-3 py-2"
            >
              <div className="h-3 w-24 rounded bg-[var(--bg-tertiary)]" />
              <div className="mt-2 h-2.5 w-2/3 rounded bg-[var(--bg-tertiary)]" />
            </div>
          ))}
        </div>
      ) : blocks.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--text-tertiary)]">
          现在没有需要提醒的事。
        </p>
      ) : (
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {blocks.map((block) => (
            <Block
              key={block.id}
              block={block}
              candidatesById={candidatesById}
              verdict={feedback[block.id]}
              onFeedback={sendFeedback}
              onHide={openHideMenu}
            />
          ))}
        </div>
      )}

      {state.error ? (
        <p className="mt-2 text-[0.6875rem] text-[var(--text-tertiary)]">
          建议加载失败，稍后会自动重试。
        </p>
      ) : null}

      {menu ? (
        <div
          className="fixed z-50 min-w-[180px] rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] py-1 shadow-lg"
          style={{ left: menu.x, top: menu.y }}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.stopPropagation()}
        >
          <div className="hud-mono border-b border-[var(--border)] px-2.5 py-1.5 text-[0.625rem] text-[var(--text-tertiary)]">
            {truncateTitle(menu.title)}
          </div>
          {menu.candidates.length === 1 ? (
            <button
              type="button"
              onClick={() => {
                const ids = menu.candidates.map((item) => item.id);
                setMenu(null);
                hideCandidates(ids);
              }}
              className="block w-full px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-tertiary)] hover:text-[var(--accent)]"
            >
              不再显示这条
            </button>
          ) : (
            menu.candidates.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  const ids = [item.id];
                  setMenu(null);
                  hideCandidates(ids);
                }}
                className="block w-full px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-tertiary)] hover:text-[var(--accent)]"
              >
                不再显示：{truncateTitle(item.title)}
              </button>
            ))
          )}
        </div>
      ) : null}
    </section>
  );
}

function truncateTitle(text) {
  const value = String(text || '');
  return value.length > 14 ? `${value.slice(0, 13)}…` : value;
}

function ModeChip({ board }) {
  if (!board) return null;
  const hint =
    board.mode === 'llm'
      ? board.model || '模型'
      : board.degradedReason === 'daily-budget'
        ? '今日模型调用已达上限'
        : board.degradedReason === 'quiet-hours'
          ? '静默时段'
          : board.degradedReason === 'no-new-event'
            ? '没有新事件，沿用上一版编排'
            : board.degradedReason === 'model-pending'
              ? 'AI 编排生成中，先看规则版面'
              : '模型暂不可用';
  return (
    <span
      className="hud-mono text-[0.5625rem] uppercase tracking-[0.14em] text-[var(--text-tertiary)]"
      title={hint}
    >
      {board.mode === 'llm' ? 'AI 编排' : '规则版面'}
      {board.cached ? ' · 缓存' : ''}
    </span>
  );
}

/**
 * 块宽：移动端一律占满，sm 最多 2 列，lg 才按模型给的 1~4 列。
 */
const SPAN_CLASS = {
  1: 'col-span-1',
  2: 'col-span-1 sm:col-span-2',
  3: 'col-span-1 sm:col-span-2 lg:col-span-3',
  4: 'col-span-1 sm:col-span-2 lg:col-span-4',
};

/**
 * 块渲染：上一版的分块卡片网格 —— 每块一张带边框的卡，span 决定占几列。
 * focus 是醒目卡，list 卡内可滚动，全部保留右键隐藏/实时倒计时/新闻详情。
 */
function Block({ block, candidatesById, verdict, onFeedback, onHide }) {
  const items = (block.candidates || [])
    .map((id) => candidatesById.get(id))
    .filter(Boolean);
  const span = Math.max(1, Math.min(4, Number(block.span) || 2));
  const spanClass = SPAN_CLASS[span] || SPAN_CLASS[2];
  const tone = block.tone || 'info';
  const isFocus = block.type === 'focus';

  const cardClass = `flex flex-col rounded-xl border p-3 ${spanClass} ${
    isFocus && tone === 'warn'
      ? 'border-[color:color-mix(in_srgb,#ffa66c_34%,transparent)] bg-[color:color-mix(in_srgb,#ffa66c_6%,transparent)]'
      : 'border-[var(--border)]'
  }`;

  if (block.type === 'metrics') {
    return (
      <div
        className={`rounded-xl border border-[var(--border)] p-3 ${spanClass}`}
      >
        <div className="grid grid-cols-2 gap-3">
          {block.items.map((item) => (
            <div key={item.key || item.label}>
              <div className="hud-label text-[var(--text-tertiary)]">
                {item.label}
              </div>
              <div className="hud-mono mt-1 text-lg leading-none">
                {item.value}
              </div>
              {item.pct != null ? (
                <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-[var(--bg-tertiary)]">
                  <div
                    className={`h-full ${item.tone === 'warn' ? 'bg-[#ffa66c]' : 'bg-[var(--accent)]'}`}
                    style={{
                      width: `${Math.max(0, Math.min(100, item.pct))}%`,
                    }}
                  />
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (block.type === 'digest') {
    return (
      <div className={cardClass}>
        <DigestBlock block={block} />
      </div>
    );
  }

  if (block.type === 'plan') {
    return (
      <PlanBlock
        block={block}
        candidatesById={candidatesById}
        verdict={verdict}
        onFeedback={onFeedback}
        onHide={onHide}
      />
    );
  }

  if (block.type === 'note') {
    return (
      <div
        className={`group rounded-xl border border-[var(--border)] p-3 ${spanClass}`}
        onContextMenu={(event) => {
          if (items.length === 0) return;
          onHide(event, {
            title: block.title || items[0]?.title || '这条建议',
            candidates: items.map((item) => ({
              id: item.id,
              title: item.title,
            })),
          });
        }}
      >
        {block.title ? (
          <div className="text-sm text-[var(--text-primary)]">
            {block.title}
          </div>
        ) : null}
        {block.say ? (
          <p className="mt-1 text-xs leading-relaxed text-[var(--text-tertiary)]">
            {block.say}
          </p>
        ) : null}
        {items.length > 0 ? (
          <ul className="mt-2 space-y-1.5">
            {items.map((candidate) => (
              <li key={candidate.id}>
                <CandidateRow candidate={candidate} onHide={onHide} />
              </li>
            ))}
          </ul>
        ) : null}
        <FeedbackRow
          block={block}
          items={items}
          verdict={verdict}
          onFeedback={onFeedback}
        />
      </div>
    );
  }

  const shown = isFocus ? items.slice(0, 2) : items;
  // 列表项多的时候卡片内滚动，不再整卡撑高。
  const scrollable = !isFocus && shown.length > 5;
  // 整张卡都能右键呼出「不再显示」；条目上右键则只针对那一条。
  const blockMenu = (event) => {
    if (items.length === 0) return;
    onHide(event, {
      title: block.title || items[0]?.title || '这条建议',
      candidates: items.map((item) => ({ id: item.id, title: item.title })),
    });
  };
  return (
    <div className={`group ${cardClass}`} onContextMenu={blockMenu}>
      {block.title ? (
        <div
          className={`mb-1 ${isFocus ? 'text-[15px] font-medium text-[var(--text-primary)]' : 'hud-label text-[var(--text-tertiary)]'}`}
        >
          {block.title}
          {scrollable ? (
            <span className="hud-mono ml-2 text-[0.5625rem] font-normal text-[var(--text-tertiary)]">
              {shown.length} 条 · 可滚动
            </span>
          ) : null}
        </div>
      ) : null}

      {block.say && shown.length === 0 ? (
        <p
          className={`text-sm ${isFocus ? 'text-[var(--text-secondary)]' : 'text-xs text-[var(--text-tertiary)]'}`}
        >
          {block.say}
        </p>
      ) : null}

      <ul
        className={`${isFocus ? 'space-y-1.5' : 'space-y-1.5'} ${scrollable ? 'max-h-44 overflow-y-auto pr-1' : ''}`}
      >
        {shown.map((candidate) => (
          <li key={candidate.id}>
            <CandidateRow candidate={candidate} onHide={onHide} />
          </li>
        ))}
      </ul>

      {block.say && shown.length > 0 ? (
        <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
          {block.say}
        </p>
      ) : null}

      <FeedbackRow
        block={block}
        items={items}
        verdict={verdict}
        onFeedback={onFeedback}
        cta={block.cta}
      />
    </div>
  );
}

/**
 * 行动清单块（AI 的 plan 块）：有序步骤，每步可勾选。
 * 勾选状态存 localStorage（按候选 id 组合做 key），刷新/隔天不丢；
 * 步骤文字可点进对应候选（作业详情/课表/钉钉会话）。
 */
function PlanBlock({ block, candidatesById, verdict, onFeedback, onHide }) {
  const span = Math.max(1, Math.min(4, Number(block.span) || 2));
  const tone = block.tone || 'info';
  const steps = (block.steps || [])
    .map((step) => ({ step, candidate: candidatesById.get(step.id) }))
    .filter((entry) => entry.candidate);
  const items = steps.map((entry) => entry.candidate);
  const storageKey = `dash-plan-done:${steps.map((entry) => entry.step.id).join('|')}`;
  const [doneMap, setDoneMap] = useState({});

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      setDoneMap(raw ? JSON.parse(raw) || {} : {});
    } catch {
      setDoneMap({});
    }
  }, [storageKey]);

  const toggle = (id) => {
    setDoneMap((prev) => {
      const nextMap = { ...prev, [id]: !prev[id] };
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(nextMap));
      } catch {
        /* localStorage 不可用时仅本次会话生效 */
      }
      return nextMap;
    });
  };

  const cardClass = `group flex flex-col rounded-xl border p-3 ${SPAN_CLASS[span] || SPAN_CLASS[2]} ${
    tone === 'warn'
      ? 'border-[color:color-mix(in_srgb,#ffa66c_34%,transparent)] bg-[color:color-mix(in_srgb,#ffa66c_6%,transparent)]'
      : 'border-[var(--border)]'
  }`;

  return (
    <div
      className={cardClass}
      onContextMenu={(event) => {
        if (items.length === 0) return;
        onHide(event, {
          title: block.title || '这份行动清单',
          candidates: items.map((item) => ({ id: item.id, title: item.title })),
        });
      }}
    >
      {block.title ? (
        <div className="hud-label mb-1 text-[var(--text-tertiary)]">
          {block.title}
        </div>
      ) : null}
      {block.say ? (
        <p className="mb-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
          {block.say}
        </p>
      ) : null}
      <ol className="space-y-1.5">
        {steps.map((entry, index) => {
          const { step, candidate } = entry;
          const done = Boolean(doneMap[step.id]);
          const label = (
            <>
              <span
                className={`text-sm transition-colors group-hover/candidate:text-[var(--accent)] ${
                  done
                    ? 'text-[var(--text-tertiary)] line-through'
                    : 'text-[var(--text-primary)]'
                }`}
              >
                {index + 1}. {step.text}
              </span>
              {step.minutes ? (
                <span className="hud-mono ml-2 text-[0.625rem] text-[var(--text-tertiary)]">
                  约 {step.minutes} 分钟
                </span>
              ) : null}
            </>
          );
          return (
            <li key={step.id} className="flex items-start gap-2">
              <button
                type="button"
                aria-label={done ? '标记未完成' : '标记完成'}
                onClick={() => toggle(step.id)}
                className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border transition-colors ${
                  done
                    ? 'border-[var(--accent)] bg-[var(--accent)]'
                    : 'border-[var(--border)] hover:border-[var(--accent)]'
                }`}
              >
                {done ? (
                  <span className="text-[10px] leading-none text-white">✓</span>
                ) : null}
              </button>
              <div
                className={candidate.href ? 'group/candidate' : ''}
                onContextMenu={(event) =>
                  onHide(event, {
                    title: candidate.title,
                    candidates: [{ id: candidate.id, title: candidate.title }],
                  })
                }
              >
                {candidate.href ? (
                  <Link href={candidate.href} className="block">
                    {label}
                  </Link>
                ) : (
                  label
                )}
                {candidate.detail ? (
                  <span className="block text-xs leading-snug text-[var(--text-tertiary)]">
                    {candidate.detail}
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      <FeedbackRow
        block={block}
        items={items}
        verdict={verdict}
        onFeedback={onFeedback}
      />
    </div>
  );
}

/** 卡内单条候选：标题一行（可点击、可右键隐藏），detail 淡色在下。 */
function CandidateRow({ candidate, onHide = null }) {
  const inner = (
    <>
      <span className="block text-sm text-[var(--text-primary)] transition-colors group-hover/candidate:text-[var(--accent)]">
        {candidate.title}
        {candidate.startAbs ? <LiveCountdown at={candidate.startAbs} /> : null}
      </span>
      {candidate.detail ? (
        <span className="mt-0.5 block text-xs leading-snug text-[var(--text-tertiary)]">
          {candidate.detail}
        </span>
      ) : null}
    </>
  );
  const className = 'group/candidate block transition-colors';
  const content = candidate.href ? (
    <Link href={candidate.href} className={className}>
      {inner}
    </Link>
  ) : (
    <div className={className}>{inner}</div>
  );
  // 右键单条 → 只针对这条的菜单（阻止冒泡，避免被整卡菜单覆盖）。
  return onHide ? (
    <div
      onContextMenu={(event) =>
        onHide(event, {
          title: candidate.title,
          candidates: [{ id: candidate.id, title: candidate.title }],
        })
      }
    >
      {content}
    </div>
  ) : (
    content
  );
}

/** 实时倒计时：客户端每 30 秒自算，缓存版面里的时间不会过期。 */
function LiveCountdown({ at }) {
  const [nowMs, setNowMs] = useState(null);
  useEffect(() => {
    const update = () => setNowMs(Date.now());
    update();
    const timer = setInterval(update, 30 * 1000);
    return () => clearInterval(timer);
  }, []);
  if (nowMs == null) return null;
  const ms = new Date(at).getTime() - nowMs;
  if (!Number.isFinite(ms)) return null;
  const minutes = Math.round(ms / 60000);
  let label = null;
  if (minutes > 0 && minutes <= 180) label = `还有 ${minutes} 分钟`;
  else if (minutes <= 0 && minutes > -90) label = '进行中 / 刚结束';
  if (!label) return null;
  return (
    <span className="hud-mono ml-2 shrink-0 text-[0.625rem] text-[#ffa66c]">
      {label}
    </span>
  );
}

/** 早报块：新闻条目可点击，点开按需生成 AI 整理（配图 + 原文链接，生成过一次的直接读缓存）。 */
function DigestBlock({ block }) {
  const items = useMemo(
    () => (Array.isArray(block.items) ? block.items : []),
    [block.items],
  );
  const [openKey, setOpenKey] = useState(null);
  const [details, setDetails] = useState({}); // key -> {detail, links, images, loading, error}

  const loadDetail = useCallback(
    async (item) => {
      if (details[item.key]?.detail || details[item.key]?.loading) return;
      setDetails((prev) => ({
        ...prev,
        [item.key]: { ...prev[item.key], loading: true },
      }));
      try {
        const response = await fetch('/api/dashboard/news-detail', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: item.text,
            date: block.date || null,
            link: item.link || null,
          }),
        });
        const payload = await response.json();
        setDetails((prev) => ({
          ...prev,
          [item.key]: payload?.ok
            ? {
                detail: payload.detail,
                links: payload.links || [],
                images: payload.images || [],
                loading: false,
                cached: payload.cached,
              }
            : { error: payload?.error || 'failed', loading: false },
        }));
      } catch {
        setDetails((prev) => ({
          ...prev,
          [item.key]: { error: 'failed', loading: false },
        }));
      }
    },
    [details, block.date],
  );

  const toggle = (item) => {
    const next = openKey === item.key ? null : item.key;
    setOpenKey(next);
    if (next) loadDetail(item);
  };

  // 编号条目按「行文本 → 条目」匹配（key 是行文本的 sha1，与服务端解析一致）。
  const itemsByText = useMemo(
    () => new Map(items.map((item) => [item.text, item])),
    [items],
  );

  const renderDetail = (item) => {
    const detail = openKey === item?.key ? details[item.key] : null;
    if (!detail) return null;
    return (
      <div className="mt-1 mb-1.5 rounded-xl bg-[var(--bg-tertiary)]/50 px-3 py-2 text-[13px] leading-relaxed text-[var(--text-secondary)]">
        {detail.error ? (
          <span className="text-[#ffa66c]">
            {detail.error === 'refused'
              ? '这条 AI 摘要暂时没生成出来，点下面的原文链接看报道，或再点一次重试。'
              : `详情生成失败（${detail.error}），稍后再试。`}
          </span>
        ) : detail.detail ? (
          <>
            {detail.images?.length > 0 ? (
              // 等宽双栏：只有一张图时占一半宽，两张并排等宽，object-cover 不变形。
              <div className="mb-2 flex gap-2">
                {detail.images.map((src) => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    key={src}
                    src={`/api/dashboard/news-image?u=${encodeURIComponent(src)}`}
                    alt=""
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    className="h-28 min-w-0 flex-1 basis-0 rounded-lg border border-[var(--border)] object-cover"
                    onError={(event) => {
                      event.currentTarget.style.display = 'none';
                    }}
                  />
                ))}
              </div>
            ) : null}
            <div className="space-y-1.5">
              {renderSimpleMarkdown(detail.detail)}
            </div>
            {detail.links?.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                {detail.links.map((url) => (
                  <a
                    key={url}
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    className="hud-mono text-[0.625rem] text-[var(--text-tertiary)] underline decoration-dotted transition-colors hover:text-[var(--accent)]"
                  >
                    原文链接 ↗
                  </a>
                ))}
              </div>
            ) : null}
            {detail.cached ? null : (
              <span className="hud-mono mt-1 block text-[0.5625rem] text-[var(--text-tertiary)]">
                本次新生成，已缓存
              </span>
            )}
          </>
        ) : (
          <span className="text-[var(--text-tertiary)]">生成中…</span>
        )}
      </div>
    );
  };

  // 早报正文按行渲染：分类标题 / 加粗大标题 / 编号条目（可点开详情）/ 普通段落。
  const markdownLines = String(block.markdown || '')
    .split(/\r?\n/)
    .filter((line) => line.trim());
  const nodes = [];
  for (const raw of markdownLines) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const bold = /^\*\*(.+?)\*\*:?$/.exec(line);
    const numbered = /^(\d{1,2})[.、)]\s*(.+)$/.exec(line);
    const bullet = /^[-*+]\s+(.+)$/.exec(line);
    const nodeKey = `l-${nodes.length}`;

    if (heading) {
      nodes.push(
        <div
          key={nodeKey}
          className="mt-3 text-[15px] font-semibold text-[var(--text-primary)] first:mt-0"
        >
          {heading[1]}
        </div>,
      );
      continue;
    }
    if (bold) {
      nodes.push(
        <p
          key={nodeKey}
          className="mt-1.5 text-[15px] font-medium leading-relaxed text-[var(--text-secondary)]"
        >
          {inline(bold[1])}
        </p>,
      );
      continue;
    }
    if (numbered) {
      const item = itemsByText.get(numbered[2].trim());
      if (!item) {
        nodes.push(
          <p
            key={nodeKey}
            className="text-[15px] leading-relaxed text-[var(--text-secondary)]"
          >
            {numbered[1]}. {inline(numbered[2])}
          </p>,
        );
        continue;
      }
      nodes.push(
        <div key={nodeKey}>
          <button
            type="button"
            onClick={() => toggle(item)}
            className="block w-full text-left text-[15px] leading-relaxed text-[var(--text-secondary)] transition-colors hover:text-[var(--accent)]"
          >
            {numbered[1]}. {inline(numbered[2])}
            {item.link ? (
              <a
                href={item.link}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => event.stopPropagation()}
                className="hud-mono ml-1.5 inline-block align-baseline text-[0.6875rem] text-[var(--text-tertiary)] underline decoration-dotted transition-colors hover:text-[var(--accent)]"
              >
                原文↗
              </a>
            ) : null}
            {details[item.key]?.loading ? (
              <span className="hud-mono ml-2 text-[0.625rem] text-[var(--text-tertiary)]">
                生成中…
              </span>
            ) : null}
          </button>
          {renderDetail(item)}
        </div>,
      );
      continue;
    }
    if (bullet) {
      nodes.push(
        <p
          key={nodeKey}
          className="flex gap-1.5 text-[15px] leading-relaxed text-[var(--text-secondary)]"
        >
          <span className="text-[var(--text-tertiary)]">·</span>
          <span>{inline(bullet[1])}</span>
        </p>,
      );
      continue;
    }
    nodes.push(
      <p
        key={nodeKey}
        className="mt-1.5 text-[15px] leading-relaxed text-[var(--text-secondary)]"
      >
        {inline(line)}
      </p>,
    );
  }

  return (
    <div>
      <details open>
        <summary className="flex cursor-pointer list-none items-baseline justify-between gap-2">
          <span className="hud-label text-[var(--text-tertiary)]">
            {block.title || '早报'}
            {items.length > 0 ? (
              <span className="hud-mono ml-2 text-[0.625rem] font-normal">
                点击新闻看详情
              </span>
            ) : null}
          </span>
          <span className="hud-mono text-[0.625rem] text-[var(--text-tertiary)]">
            {block.date || ''}
          </span>
        </summary>
        <div className="mt-2 space-y-1">{nodes}</div>
      </details>
    </div>
  );
}

/** 卡底：有用/忽略，恢复上一版的常显样式。 */
function FeedbackRow({ block, items, verdict, onFeedback, cta = null }) {
  if (items.length === 0 && !cta) return null;
  return (
    <div className="mt-auto flex items-center justify-between gap-2 pt-2">
      {cta?.href ? (
        <Link
          href={cta.href}
          className="hud-mono text-[0.625rem] text-[var(--text-tertiary)] transition-colors hover:text-[var(--accent)]"
        >
          {cta.label || '打开'} →
        </Link>
      ) : (
        <span />
      )}
      {items.length > 0 ? (
        <div className="flex items-center gap-2">
          {verdict ? (
            <span className="hud-mono text-[0.5625rem] text-[var(--text-tertiary)]">
              {verdict === 'useful' ? '已标记有用' : '已忽略'}
            </span>
          ) : (
            <>
              <button
                type="button"
                onClick={() => onFeedback(block, 'useful')}
                className="hud-mono text-[0.5625rem] text-[var(--text-tertiary)] transition-colors hover:text-[var(--accent)]"
              >
                有用
              </button>
              <button
                type="button"
                onClick={() => onFeedback(block, 'ignore')}
                className="hud-mono text-[0.5625rem] text-[var(--text-tertiary)] transition-colors hover:text-[#ffa66c]"
              >
                忽略
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** 极简 markdown：早报只有几行，不值得为它引入完整的渲染器。 */
function renderSimpleMarkdown(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const nodes = [];
  let list = [];

  const flushList = () => {
    if (list.length === 0) return;
    nodes.push(
      <ul key={`ul-${nodes.length}`} className="ml-4 list-disc space-y-1">
        {list.map((item, index) => (
          <li key={index}>{inline(item)}</li>
        ))}
      </ul>,
    );
    list = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushList();
      continue;
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      list.push(bullet[1]);
      continue;
    }
    flushList();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      nodes.push(
        <div
          key={`h-${nodes.length}`}
          className="text-sm font-medium text-[var(--text-primary)]"
        >
          {heading[1]}
        </div>,
      );
      continue;
    }
    nodes.push(<p key={`p-${nodes.length}`}>{inline(line)}</p>);
  }
  flushList();
  return nodes;
}

function inline(text) {
  const parts = String(text).split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, index) => {
    const bold = /^\*\*([^*]+)\*\*$/.exec(part);
    if (bold) {
      return (
        <strong key={index} className="font-medium text-[var(--text-primary)]">
          {bold[1]}
        </strong>
      );
    }
    return <span key={index}>{part}</span>;
  });
}

function formatClock(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// 无 props 的大面板：工作台首页的时钟等局部状态更新时不必跟着重渲染。
export default memo(SuggestionsPanel);
