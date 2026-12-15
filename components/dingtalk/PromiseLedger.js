'use client';

import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Handshake, RefreshCw, XCircle } from 'lucide-react';

/**
 * 承诺台账（promise-keeper）——消息监控页里的「信誉系统」面板。
 *
 * 数据来自 /api/promise-keeper：钉钉聊天 + AI 听记里抽出的软承诺
 * （「我回头发你」「下周给你」）。我的承诺已联动看板待办；AI 代发的承诺
 * 到期由 worker 自动兑现。这里只做查看和手动关闭（办完了 / 不算了）。
 */

const CARD =
  'rounded-2xl border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] bg-[var(--bg-secondary)]';

function fmtDue(iso, known) {
  if (!iso) return '没说死';
  const d = new Date(iso);
  const diff = d.getTime() - Date.now();
  const day = 24 * 60 * 60 * 1000;
  const stamp = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diff < 0) return `${stamp}（逾期 ${Math.ceil(-diff / day)} 天）`;
  if (diff < day) return `${stamp}（今天）`;
  return `${stamp}（${Math.ceil(diff / day)} 天后）`;
}

export default function PromiseLedger() {
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showDone, setShowDone] = useState(false);

  const load = useCallback(async () => {
    try {
      const status = showDone ? 'open&status=fulfilled' : 'open';
      const res = await fetch(`/api/promise-keeper?status=${status}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setEntries(Array.isArray(data.entries) ? data.entries : []);
    } catch {
      // 网络抖动保留旧列表
    } finally {
      setLoading(false);
    }
  }, [showDone]);

  useEffect(() => {
    load();
    const id = setInterval(load, 60000);
    return () => clearInterval(id);
  }, [load]);

  const decide = useCallback(
    async (id, status) => {
      setEntries((list) => list.filter((e) => e.id !== id));
      try {
        await fetch('/api/promise-keeper', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, status }),
        });
      } catch {
        load();
      }
    },
    [load],
  );

  const overdue = entries.filter((e) => e.dueAt && new Date(e.dueAt) < new Date());

  return (
    <section className={CARD + ' p-4'}>
      <div className="mb-3 flex items-center gap-2">
        <Handshake size={15} className="text-[var(--text-secondary)]" />
        <span className="text-sm font-semibold">承诺台账</span>
        {overdue.length > 0 ? (
          <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] text-red-400">
            {overdue.length} 条逾期
          </span>
        ) : null}
        <span className="ml-auto text-xs text-[var(--text-secondary)]">
          {loading ? '加载中…' : `${entries.length} 条未兑现`}
        </span>
        <button
          onClick={() => setShowDone((v) => !v)}
          className="text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          {showDone ? '只看未兑现' : '看已兑现'}
        </button>
        <button onClick={load} className="text-[var(--text-secondary)]" title="刷新">
          <RefreshCw size={14} />
        </button>
      </div>

      {!loading && entries.length === 0 ? (
        <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
          暂无{showDone ? '已兑现' : '未兑现'}承诺。聊天里说「回头发你」「下周给你」，
          或听记里有承诺，都会自动记进来；你的承诺会同时出现在看板待办里。
        </p>
      ) : null}

      <ul className="space-y-2">
        {entries.map((e) => {
          const isOverdue = e.status === 'open' && e.dueAt && new Date(e.dueAt) < new Date();
          return (
            <li
              key={e.id}
              className="rounded-xl bg-[var(--bg-tertiary)] px-3 py-2.5"
            >
              <div className="flex items-start gap-2">
                <span
                  className={`mt-0.5 shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                    e.maker === 'ai'
                      ? 'bg-blue-500/10 text-blue-400'
                      : 'bg-[var(--accent)]/10 text-[var(--accent)]'
                  }`}
                >
                  {e.maker === 'ai' ? 'AI 代发' : '我'}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm leading-snug text-[var(--text-primary)]">
                    {e.counterparty ? `答应 ${e.counterparty}：` : ''}
                    {e.task}
                  </p>
                  <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]" title={e.quote}>
                    「{e.quote}」
                  </p>
                  <p className={`mt-1 text-[11px] ${isOverdue ? 'text-red-400' : 'text-[var(--text-secondary)]'}`}>
                    {fmtDue(e.dueAt, e.dueKnown)} · {e.conversationTitle || e.sourceRef || e.source}
                  </p>
                </div>
                {e.status === 'open' ? (
                  <div className="flex shrink-0 gap-1">
                    <button
                      onClick={() => decide(e.id, 'fulfilled')}
                      title="办完了"
                      className="rounded-md p-1.5 text-green-500 hover:bg-[var(--bg-secondary)]"
                    >
                      <CheckCircle2 size={15} />
                    </button>
                    <button
                      onClick={() => decide(e.id, 'cancelled')}
                      title="不算了"
                      className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-secondary)]"
                    >
                      <XCircle size={15} />
                    </button>
                  </div>
                ) : (
                  <span className="shrink-0 text-[11px] text-[var(--text-secondary)]">✅ 已兑现</span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
