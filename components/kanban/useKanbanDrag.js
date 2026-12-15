'use client';

import { useCallback, useRef, useState } from 'react';

/**
 * 看板拖放的拖拽状态机。
 *
 * 原先每个 Board 只有 `handleDragOver(e) { e.preventDefault() }` —— 一句话，
 * 没有任何拖拽中的状态。后果是拖动卡片经过四列时：
 *
 *   - 用户完全不知道自己在拖哪一张。原生拖拽的幽灵图只有一张半透明截图，
 *     而且它在指针下方，正压在目标列上，遮住要放进去的位置。
 *   - 没有列高亮。四列长得一模一样（`bg-[var(--kanban-col-bg)]`），
 *     唯 一能定位目标的线索是「指针下面那一列」，在横向 4 列并排、
 *     列宽 320px 的情况下几乎不可能判断准。
 *   - 没有 dropEffect 反馈。跨列拖动到底能不能放，完全没有提示。
 *   - 落在同一列时 `handleDrop` 直接 return（`No change`），但用户
 *     已经在那个列上松手了，看到的是「什么都没发生」。
 *
 * 这里把拖拽期间需要的三件事集中管理：正在拖哪张、悬停在哪列、是否同列。
 * 用 ref 存拖拽中的 id 而不是 state：dragover 每秒能触发几十次，
 * 走 state 会把整个 Board 重渲染几十次。
 */

const DRAG_MIME = 'application/x-workdash-task';
// 自定义 MIME 在部分浏览器里读不到（安全策略），所以 text/plain 是兜底。
const DRAG_FALLBACK_MIME = 'text/plain';

export function useKanbanDrag({ onDropTask } = {}) {
  // 拖拽中才需要的信息放 ref：dragover 的触发频率高到不该进 state。
  const draggingTaskRef = useRef(null);
  const [dragTaskId, setDragTaskId] = useState(null);
  const [overColumn, setOverColumn] = useState(null);

  const readTaskId = (event) => {
    const transfer = event.dataTransfer;
    if (!transfer) return null;
    return (
      transfer.getData(DRAG_MIME) ||
      transfer.getData(DRAG_FALLBACK_MIME) ||
      null
    );
  };

  const handleDragStart = useCallback((event, taskId) => {
    draggingTaskRef.current = taskId;
    setDragTaskId(taskId);
    const transfer = event.dataTransfer;
    if (transfer) {
      transfer.setData(DRAG_MIME, taskId);
      transfer.setData(DRAG_FALLBACK_MIME, taskId);
      // 'move' 会让浏览器把指针变成移动十字，暗示这是搬运而不是复制。
      // 不设的话默认是 'copy'，用户会以为会多出一张卡。
      transfer.effectAllowed = 'move';
    }
  }, []);

  const clearOverColumn = useCallback((status) => {
    setOverColumn((previous) => (previous === status ? null : previous));
  }, []);

  const handleDragEnd = useCallback(() => {
    draggingTaskRef.current = null;
    setDragTaskId(null);
    setOverColumn(null);
  }, []);

  // dragover 必须 preventDefault，否则 drop 根本不触发。这不是可选项。
  const handleDragOver = useCallback((event, status, currentStatusOf) => {
    event.preventDefault();
    const transfer = event.dataTransfer;
    const taskId = readTaskId(event) || draggingTaskRef.current;
    if (transfer) {
      // 落在卡片当前所在列时明确给 'none'：拖拽光标会变成禁止符，
      // 这比让用户松手后什么都没发生要好。
      const sameColumn = currentStatusOf?.(taskId) === status;
      transfer.dropEffect = sameColumn ? 'none' : 'move';
    }
    setOverColumn((previous) => (previous === status ? previous : status));
  }, []);

  const handleDrop = useCallback(
    async (event, status) => {
      event.preventDefault();
      const taskId = readTaskId(event) || draggingTaskRef.current;
      handleDragEnd();
      if (!taskId) return null;
      return onDropTask?.(taskId, status);
    },
    [handleDragEnd, onDropTask],
  );

  // 键盘可达：卡片能选中后用方向键换列。拖拽对键盘和触屏都是不可用的，
  // 之前唯一的替代是卡片右上角的 status 下拉（功能在，但没暴露成
  // 「移动」语义）。
  return {
    dragTaskId,
    overColumn,
    isDragging: dragTaskId != null,
    handleDragStart,
    handleDragEnd,
    handleDragOver,
    handleDrop,
    clearOverColumn,
  };
}
