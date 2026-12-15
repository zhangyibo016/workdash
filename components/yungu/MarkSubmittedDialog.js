'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/Dialog';
import { cn } from '@/lib/utils';
import { AlertTriangle, Check } from 'lucide-react';

// 成功态停留多久后自动关闭，和作业提交弹窗保持一致。
const SUCCESS_HOLD_MS = 1600;

/**
 * 「标记为已提交」确认弹窗。
 *
 * 和作业提交不同，这个动作不上传任何内容，只是把作业在云谷标记为已交 ——
 * 仅对教师未要求上传附件的作业开放。因为是真实写操作，仍然先确认再发。
 * 回执「冻结」在组件内部、退场动画跑完再由父组件清理，理由与
 * SubmitReviewDialog 相同：不能让成功提示在淡出时闪回确认态。
 */
export default function MarkSubmittedDialog({
  open,
  onClose,
  onConfirm,
  taskTitle = '',
  marking = false,
  successMessage = null,
  errorMessage = null,
  onClosed = null,
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [receipt, setReceipt] = useState(null);
  useEffect(() => {
    if (successMessage) setReceipt(successMessage);
  }, [successMessage]);

  useEffect(() => {
    if (marking) setReceipt(null);
  }, [marking]);

  const closing = !open && Boolean(receipt);
  const succeeded = Boolean(successMessage) || closing;
  const failed = !succeeded && Boolean(errorMessage);

  useEffect(() => {
    if (!open || !receipt) return undefined;
    const timer = setTimeout(() => onCloseRef.current?.(), SUCCESS_HOLD_MS);
    return () => clearTimeout(timer);
  }, [open, receipt]);

  const wasOpenRef = useRef(open);
  useEffect(() => {
    if (wasOpenRef.current && !open) onClosed?.();
    wasOpenRef.current = open;
  }, [open, onClosed]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      dismissible={!marking && !succeeded}
      title={succeeded ? '已标记' : failed ? '标记失败' : '标记为已提交'}
      description={
        succeeded
          ? '已标记为已提交，本弹窗将自动关闭。'
          : failed
            ? '未标记，请根据下方原因处理后重试。'
            : `这条作业不要求上传附件。标记后云谷会把「${taskTitle || '该作业'}」记为已交，教师会看到已完成，且不可再从这里撤销。`
      }
      footer={
        succeeded ? (
          <div className="flex w-full justify-end">
            <Button type="button" onClick={onClose}>
              好的
            </Button>
          </div>
        ) : (
          <div className="flex w-full gap-2">
            <Button
              type="button"
              variant="ghost"
              className="text-[var(--error)]"
              onClick={onClose}
              disabled={marking}
            >
              取消
            </Button>
            <div className="ml-auto flex gap-2">
              <Button type="button" onClick={onConfirm} disabled={marking}>
                {marking ? '标记中…' : failed ? '重试标记' : '确认标记'}
              </Button>
            </div>
          </div>
        )
      }
    >
      {succeeded ? (
        <div
          className="animate-rise-in flex flex-col items-center gap-3 py-2 text-center"
          role="status"
          aria-live="polite"
        >
          <span
            className={cn(
              'flex h-12 w-12 items-center justify-center rounded-full',
              'bg-[color:color-mix(in_srgb,var(--success)_18%,transparent)]',
              'ring-1 ring-[color:color-mix(in_srgb,var(--success)_45%,transparent)]',
            )}
          >
            <Check
              size={24}
              className="text-[var(--success)]"
              aria-hidden="true"
            />
          </span>
          <p className="text-sm font-medium text-[var(--text-primary)]">
            {receipt ?? successMessage}
          </p>
        </div>
      ) : failed ? (
        <div
          className="animate-rise-in flex items-start gap-3 rounded-lg border border-[color:color-mix(in_srgb,var(--error)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--error)_10%,transparent)] px-3 py-2.5"
          role="alert"
        >
          <AlertTriangle
            size={17}
            className="mt-0.5 shrink-0 text-[var(--error)]"
            aria-hidden="true"
          />
          <p className="min-w-0 flex-1 break-words text-sm text-[var(--text-primary)]">
            {errorMessage}
          </p>
        </div>
      ) : null}
    </Dialog>
  );
}
