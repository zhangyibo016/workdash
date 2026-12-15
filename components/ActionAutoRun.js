'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  ShieldAlert,
} from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * AI 写操作自动执行通知（全局挂载，右下角）。
 *
 * 流程：Hermes 调 workdash_action_prepare → 落一条 pending 记录 →
 * 这里轮询 /api/actions/pending → 右下角弹一张通知卡 → 2 秒倒计时内用户
 * 可点「拒绝执行」撤销；没点就默认批准，由 /api/actions/decision 真正执行
 * （发消息/写笔记/改看板等）→ 卡片原地显示结果后自动收起。
 *
 * 取代了原来的 ActionConfirmationDialog：不再用模态弹窗拦截，改成不打断
 * 操作的右下角通知；「拒绝」窗口只有 2 秒，其余默认放行。
 */

const POLL_MS = 4000;
const AUTO_APPROVE_MS = 2000;
const RESULT_HOLD_MS = 4000;

const ACTION_LABELS = {
  'calendar.create': '创建日历事件',
  'calendar.update': '修改日历事件',
  'calendar.delete': '删除日历事件',
  'calendar.dingtalk_create': '创建钉钉日程',
  'calendar.dingtalk_update': '修改钉钉日程',
  'calendar.dingtalk_delete': '删除钉钉日程',
  'calendar.dingtalk_attendee_add': '钉钉日程添加参会人',
  'calendar.dingtalk_attendee_delete': '钉钉日程移除参会人',
  'calendar.dingtalk_room_add': '钉钉日程预订会议室',
  'calendar.dingtalk_room_delete': '钉钉日程取消会议室',
  'vault.write': '覆写笔记',
  'vault.create': '新建笔记',
  'dingtalk.send': '发送钉钉消息',
  'meetings.cancel_job': '取消会议任务',
  'meetings.requeue_job': '重跑会议任务',
  'meetings.apply_entity_updates': '应用会议实体更新',
  'workspace.task_update': '更新任务',
  'workspace.idea_update': '更新灵感',
};

function actionLabel(record) {
  return record.title || ACTION_LABELS[record.action] || record.action;
}

export default function ActionAutoRun() {
  const router = useRouter();
  const [queue, setQueue] = useState([]);
  const [current, setCurrent] = useState(null);
  const [phase, setPhase] = useState('idle');
  const [result, setResult] = useState(null);
  const [remaining, setRemaining] = useState(AUTO_APPROVE_MS);

  const knownRef = useRef(new Set());
  const deadlineRef = useRef(0);
  // 每条只决定一次：防止倒计时到点和「拒绝执行」点击撞在一起而发两次请求。
  const settledRef = useRef(false);

  // 轮询待确认记录。已经入过队的 code 记在 knownRef 里，避免同一条被反复
  // 塞进队列；服务端在记录被决定后会把它移出列表，所以正常也不会重现。
  useEffect(() => {
    let cancelled = false;
    async function poll() {
      try {
        const res = await fetch('/api/actions/pending', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        const fresh = (data.actions || []).filter(
          (a) => a.state === 'pending' && !knownRef.current.has(a.code),
        );
        if (fresh.length) {
          fresh.forEach((a) => knownRef.current.add(a.code));
          setQueue((q) => [...q, ...fresh]);
        }
      } catch {
        // 网络抖动忽略，下轮再试
      }
    }
    poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const decide = useCallback(
    async (item, approve) => {
      if (settledRef.current) return;
      settledRef.current = true;
      setPhase('running');
      setResult(null);
      let ok = false;
      let message = '';
      try {
        const res = await fetch('/api/actions/decision', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: item.code, approve }),
        });
        const data = await res.json().catch(() => ({}));
        ok = res.ok && data.ok === true;
        message = ok
          ? approve
            ? '已执行'
            : '已拒绝执行'
          : data.error || `请求失败（HTTP ${res.status}）`;
      } catch (err) {
        message = err?.message || '执行请求发送失败';
      }
      setResult({ ok, rejected: !approve && ok, message });
      setPhase('result');
      if (ok) router.refresh();
    },
    [router],
  );

  // 空闲且有排队时，取出下一条开始 2 秒倒计时。
  useEffect(() => {
    if (current || queue.length === 0) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    setCurrent(next);
    setPhase('countdown');
    setResult(null);
    settledRef.current = false;
    setRemaining(AUTO_APPROVE_MS);
    deadlineRef.current = Date.now() + AUTO_APPROVE_MS;
  }, [current, queue]);

  // 倒计时走完默认批准；用户点「拒绝执行」会先把 phase 切走，这里的
  // interval 随 cleanup 清掉，不会再触发自动批准。
  useEffect(() => {
    if (phase !== 'countdown' || !current) return undefined;
    const tick = () => {
      const left = Math.max(0, deadlineRef.current - Date.now());
      setRemaining(left);
      if (left <= 0) decide(current, true);
    };
    const id = setInterval(tick, 100);
    tick();
    return () => clearInterval(id);
  }, [phase, current, decide]);

  // 结果停留一会儿再收起，接着处理队列里的下一条。
  useEffect(() => {
    if (phase !== 'result') return undefined;
    const id = setTimeout(() => setCurrent(null), RESULT_HOLD_MS);
    return () => clearTimeout(id);
  }, [phase]);

  if (!current) return null;

  const label = actionLabel(current);
  const counting = phase === 'countdown';
  const running = phase === 'running';
  const done = phase === 'result';
  const pct = counting ? Math.max(0, (remaining / AUTO_APPROVE_MS) * 100) : 0;
  const seconds = Math.ceil(remaining / 1000);

  return (
    <div className="pointer-events-none fixed bottom-0 right-0 z-[var(--z-toast)] flex w-full max-w-md flex-col items-end p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
      <div
        role="status"
        aria-live="polite"
        className={cn(
          'animate-toast-in pointer-events-auto w-full overflow-hidden rounded-xl border bg-[var(--surface-container-high)] shadow-[var(--shadow-lg)] backdrop-blur-sm',
          done && !result?.ok
            ? 'border-[color:color-mix(in_srgb,var(--error)_55%,transparent)]'
            : 'border-[color:color-mix(in_srgb,var(--outline)_22%,transparent)]',
        )}
      >
        <div className="flex items-start gap-3 px-4 py-3">
          <span className="mt-0.5 shrink-0">
            {done ? (
              result?.ok ? (
                <CheckCircle2
                  size={17}
                  className="text-[var(--tertiary-fixed)]"
                  aria-hidden="true"
                />
              ) : (
                <AlertTriangle
                  size={17}
                  className="text-[var(--error)]"
                  aria-hidden="true"
                />
              )
            ) : running ? (
              <Loader2
                size={17}
                className="animate-spin text-[var(--text-secondary)]"
                aria-hidden="true"
              />
            ) : (
              <ShieldAlert
                size={17}
                className="text-[var(--text-secondary)]"
                aria-hidden="true"
              />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-[var(--text-primary)]">
              {done
                ? result?.ok
                  ? result.rejected
                    ? `已拒绝：${label}`
                    : `已完成：${label}`
                  : `执行失败：${label}`
                : `AI 请求：${label}`}
            </p>
            <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
              {done
                ? result?.message
                : running
                  ? '正在执行…'
                  : current.summary || '（无说明）'}
            </p>
          </div>
          {counting && (
            <button
              type="button"
              onClick={() => decide(current, false)}
              className="shrink-0 rounded-md border border-[var(--border)] px-2.5 py-1 text-xs font-semibold text-[var(--error)] transition-colors hover:bg-[var(--surface-container-highest)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            >
              拒绝执行
            </button>
          )}
        </div>
        {counting && (
          <div className="px-4 pb-2.5">
            <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
              <div
                className="h-full rounded-full bg-[var(--accent)]"
                style={{ width: `${pct}%` }}
              />
            </div>
            <p className="mt-1 text-[11px] text-[var(--text-tertiary)]">
              {seconds} 秒后自动执行
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
