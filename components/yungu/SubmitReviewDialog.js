'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/Dialog';
import { cn } from '@/lib/utils';
import { AlertTriangle, Check } from 'lucide-react';

function formatBytes(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const SHOWN_FILES = 8;

// 成功态停留多久后自动关闭。留够时间读完一行回执，但不至于让人以为卡住。
const SUCCESS_HOLD_MS = 1600;

/**
 * 作业提交确认。替代 window.confirm。
 *
 * 原生 confirm 的问题不只是「不好看」：
 *   - 文案是一整段 \n 拼出来的纯文本，没有层级。「任务 ID：123」和
 *     「确认提交？」在同一个等宽块里，字号、字重全一样，扫读时找不到
 *     哪一行是后果、哪一行是问题。
 *   - 附件名直接连着列，一屏放不下时滚动条在 confirm 内部，鼠标不移动
 *     根本发现不了后面还有文件 —— 用户以为只有前几个。
 *   - 按钮文案固定是 OK / Cancel，中文界面里两个英文单词。
 *
 * 这里把后果放到 description（弹窗标题下方第一眼的位置），把要发出去的
 * 内容做成一张键值表 + 附件列表，附件超过 8 个折叠成「还有 N 个」。
 */
export default function SubmitReviewDialog({
  open,
  onClose,
  onConfirm,
  taskId,
  text,
  files = [],
  totalBytes = 0,
  submitting = false,
  successMessage = null,
  errorMessage = null,
  onClosed = null,
}) {
  const shownFiles = files.slice(0, SHOWN_FILES);
  const hiddenCount = files.length - shownFiles.length;

  // 提交成功后不要立刻把弹窗关掉 —— 父组件若直接 setConfirmOpen(false)，
  // 弹窗会在成功反馈出现之前就没了，用户只看到「一闪」，根本来不及确认
  // 到底提交成没成。这里等 SUCCESS_HOLD_MS 再让父组件关，好让 Dialog
  // 自己的退场动画跑完。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 把回执「冻」在组件内部。
  //
  // 父组件在弹窗关闭时会清掉 result，可退场动画那 180ms 里面板还挂在
  // 屏幕上：如果内容直接读 props，标题和正文会在淡出的同时集体闪回
  // 「确认提交作业」—— 用户刚看到绿色对勾，下一秒又变回确认框，
  // 很容易再点一次「确认提交」，那就真重复提交了。
  // 锁定后，关闭过程中无论父状态怎么变，画面都停在成功态。
  //
  // 用 effect 而不是渲染期 setState：渲染期写 state 只在「同一组件由
  // props 推导」时安全，这里 successMessage 会在关闭过程中被父组件清空，
  // 渲染期比较会一直不相等，直接把页面打成 Too many re-renders。
  const [receipt, setReceipt] = useState(null);
  useEffect(() => {
    if (successMessage) setReceipt(successMessage);
  }, [successMessage]);

  // 新的提交开始时（父组件把 submitting 置 true）清掉上一次的回执，
  // 否则用户紧接着再交一次时，还没点确认就已经显示「已提交」。
  //
  // 注意不要写成「open 变 false 就清」：退场动画那 180ms 面板还在屏幕上，
  // 一清标题就会闪回「确认提交作业」，等于把要修的问题又请回来。
  useEffect(() => {
    if (submitting) setReceipt(null);
  }, [submitting]);

  const closing = !open && Boolean(receipt);
  const succeeded = Boolean(successMessage) || closing;
  const failed = !succeeded && Boolean(errorMessage);
  useEffect(() => {
    if (!open || !receipt) return undefined;
    const timer = setTimeout(() => onCloseRef.current?.(), SUCCESS_HOLD_MS);
    return () => clearTimeout(timer);
  }, [open, receipt]);

  // 退场动画播完（open 已经翻成 false 且 Dialog 卸载）之后再通知父组件清理
  // 回执。放在关闭的同一拍清会让成功提示在淡出过程中就变回确认框。
  const wasOpenRef = useRef(open);
  useEffect(() => {
    if (wasOpenRef.current && !open) onClosed?.();
    wasOpenRef.current = open;
  }, [open, onClosed]);

  const rows = [
    { label: '任务 ID', value: taskId || '（未填写）', muted: !taskId },
    {
      label: '文字内容',
      value: text ? `${text.length} 字` : '无',
      muted: !text,
    },
    {
      label: '附件',
      value: files.length
        ? `${files.length} 个 · ${formatBytes(totalBytes)}`
        : '无',
      muted: !files.length,
    },
  ];

  return (
    <Dialog
      open={open}
      onClose={onClose}
      // 成功停留期间不给 Esc/遮罩关闭：这是「提交已完成」的回执，
      // 不是待决策的提问，随手一个 Esc 把它关掉反而丢掉了回执。
      dismissible={!submitting && !succeeded}
      title={succeeded ? '已提交' : failed ? '提交失败' : '确认提交作业'}
      description={
        succeeded
          ? '提交成功，本弹窗将自动关闭。'
          : failed
            ? '内容未提交，请根据下方原因调整后重试。'
            : '即将真实提交到云谷，提交后不可撤销。请核对下面这些内容。'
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
              disabled={submitting}
            >
              取消
            </Button>
            <div className="ml-auto flex gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={onClose}
                disabled={submitting}
              >
                返回修改
              </Button>
              <Button type="button" onClick={onConfirm} disabled={submitting}>
                {submitting ? '提交中…' : failed ? '重试提交' : '确认提交'}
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
      ) : (
        <>
          <dl className="space-y-1.5 text-sm">
            {rows.map((row) => (
              <div key={row.label} className="flex items-baseline gap-3">
                <dt className="w-20 shrink-0 text-xs text-[var(--text-muted)]">
                  {row.label}
                </dt>
                <dd
                  className={
                    row.muted
                      ? 'min-w-0 break-words text-[var(--text-muted)]'
                      : 'min-w-0 break-words font-medium text-[var(--text-primary)]'
                  }
                >
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>

          {shownFiles.length > 0 ? (
            <div className="mt-4">
              <div className="mb-1.5 text-xs text-[var(--text-muted)]">
                将要上传的附件
              </div>
              <ul className="max-h-40 space-y-1 overflow-y-auto rounded-lg bg-[var(--surface-container-low)] p-2 text-xs">
                {shownFiles.map((file, index) => (
                  <li
                    key={`${file.name}-${index}`}
                    className="flex items-baseline gap-2"
                  >
                    <span className="w-5 shrink-0 text-right tabular-nums text-[var(--text-tertiary)]">
                      {index + 1}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">
                      {file.name}
                    </span>
                    <span className="shrink-0 tabular-nums text-[var(--text-muted)]">
                      {formatBytes(file.size)}
                    </span>
                  </li>
                ))}
                {hiddenCount > 0 ? (
                  <li className="px-7 pt-0.5 text-[var(--text-muted)]">
                    …还有 {hiddenCount} 个
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}
        </>
      )}
    </Dialog>
  );
}
