'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/Dialog';
import { cn } from '@/lib/utils';

/**
 * AI 提交确认弹窗（全局挂载）。
 *
 * 流程：Hermes 调 yungu_submit_prepare → 落一条 pending 记录 →
 * 这里轮询 /api/yungu/submit/pending → 弹窗 → 用户点「确认提交」→
 * /api/yungu/submit/decision approve=true → 才真的执行云谷提交。
 *
 * 轮询间隔 4 秒、只发一个本地只读请求，成本和到期提醒差不多。
 * 有记录才弹，没有就不渲染任何东西。
 */

const POLL_MS = 4000;

function formatSize(size) {
  if (size == null) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export default function SubmitConfirmationDialog() {
  const router = useRouter();
  const [pendingList, setPendingList] = useState([]);
  const [deciding, setDeciding] = useState(false);
  const [result, setResult] = useState(null); // { code, ok, submitted, message, outcome }
  const timerRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    async function poll() {
      try {
        const res = await fetch('/api/yungu/submit/pending', {
          cache: 'no-store',
        });
        if (res.ok) {
          const data = await res.json();
          if (!cancelled) setPendingList(data.pending || []);
        }
      } catch {
        // 网络抖动忽略，下轮再试
      }
    }
    timerRef.current = setInterval(poll, POLL_MS);
    poll();
    return () => {
      cancelled = true;
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  const active = pendingList.find((item) => item.state === 'pending');

  async function decide(approve, code) {
    setDeciding(true);
    setResult(null);
    try {
      const res = await fetch('/api/yungu/submit/decision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, approve }),
      });
      const data = await res.json();
      setResult({
        code,
        ok: data.ok === true,
        submitted: data.submitted === true,
        message: data.error || (data.submitted ? '已提交到云谷' : '已拒绝'),
        outcome: data.outcome,
        reason: data.reason,
      });
      // 立刻刷新一遍，避免下一条 pending 还留在列表里
      const refreshed = await fetch('/api/yungu/submit/pending', {
        cache: 'no-store',
      });
      if (refreshed.ok) setPendingList((await refreshed.json()).pending || []);
      router.refresh();
    } catch {
      setResult({
        code,
        ok: false,
        submitted: false,
        message: '确认请求发送失败，请重试',
      });
    } finally {
      setDeciding(false);
    }
  }

  const open = Boolean(active || result);
  if (!open) return null;

  const item = active || {
    code: result.code,
    text: '',
    files: [],
    taskTitle: null,
  };

  const decidingThis = active ? active.code : result.code;

  return (
    <Dialog
      open={open}
      dismissible={false}
      title="确认提交作业"
      description={`Hermes 请求提交：${item.taskTitle ?? item.taskPublishId ?? '未知作业'}${
        active ? ` · ID ${item.taskPublishId}` : ''
      }`}
      footer={
        result ? (
          <Button size="sm" onClick={() => setResult(null)}>
            关闭
          </Button>
        ) : (
          <>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => decide(false, decidingThis)}
              disabled={deciding || !active}
            >
              拒绝
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => decide(true, decidingThis)}
              disabled={deciding || !active}
            >
              {deciding ? '提交中…' : '确认提交'}
            </Button>
          </>
        )
      }
    >
      {result ? (
        <div
          className={cn(
            'rounded-lg px-3 py-2.5 text-label-md',
            result.ok || result.submitted
              ? 'bg-[var(--surface-container-high)] text-[var(--text-primary)]'
              : 'bg-[var(--error-container)]/40 text-[var(--on-error-container)]',
          )}
        >
          <p className="font-medium">{result.message}</p>
          {result.submitted && result.outcome && (
            <ul className="mt-1.5 list-inside list-disc text-label-sm opacity-80">
              {result.outcome.cloud?.uploaded?.map((f) => (
                <li key={`${f.fileId}-${f.fileName}`}>已上传 {f.fileName}</li>
              ))}
              <li>
                云谷回执 code: {result.outcome.cloud?.code ?? '-'} ·
                已读回任务状态
                {result.outcome.verified?.doTaskStatus
                  ? `：${result.outcome.verified.doTaskStatus}`
                  : ''}
              </li>
            </ul>
          )}
        </div>
      ) : (
        <>
          {/* 如果 pending 里没有东西了（刚被别处处理掉），提示刷新 */}
          {!active && (
            <p className="text-label-md text-[var(--text-secondary)]">
              这条提交已经被处理，没有等待确认的内容。
            </p>
          )}
          {active && (
            <>
              <section>
                <h3 className="mb-1 text-label-sm font-medium uppercase tracking-wide text-[var(--text-tertiary)]">
                  正文
                </h3>
                <p className="whitespace-pre-wrap rounded-lg bg-[var(--surface-container-low)] px-3 py-2 text-sm leading-relaxed text-[var(--text-primary)]">
                  {item.text || '（无正文，仅交附件）'}
                </p>
              </section>
              {item.files.length > 0 && (
                <section>
                  <h3 className="mb-1 text-label-sm font-medium uppercase tracking-wide text-[var(--text-tertiary)]">
                    附件（来自 ~/Downloads）
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {item.files.map((f) => (
                      <Badge key={f.name} variant="secondary">
                        {f.name}
                        {f.size != null ? ` · ${formatSize(f.size)}` : ''}
                      </Badge>
                    ))}
                  </div>
                </section>
              )}
              <p className="text-label-sm text-[var(--text-tertiary)]">
                确认后立即发送到云谷，不可撤销。
              </p>
            </>
          )}
        </>
      )}
    </Dialog>
  );
}
