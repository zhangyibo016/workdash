'use client';

import { useCallback, useRef, useState } from 'react';

/* 日历拖放的状态机。
   以前 CalendarClient 里只有两个函数：onDragStart 写 taskId，onDragOver
   e.preventDefault()。结果就是「拖起来了，但屏幕上什么反应都没有」——
   光标下面没有一个格子告诉你会落在哪里，用户只能松手看看猜得对不对。
   真正能用的拖放至少要说清三件事：
     1. 现在拖着的到底是哪个任务（拖影 + 源卡片变灰）
     2. 指针下面这一个格子是不是落点（高亮 + 占位提示）
     3. 松手会不会成功（dropEffect，光标形态）
   这个 hook 把这三件事集中管理，MonthGrid 和 TimeGrid 共用同一套状态，
   免得两个视图的反馈不一致。 */
/* UNSCHEDULE_KEY 是一个「虚拟落点」。托盘不在日历格子里，它自己也是一个
   drop target —— 用户把卡片从 15 号拖回托盘，就是在说「这天先不排了」。
   以前只能往日历里拖、不能拖回来，想撤销一次误排只能去 API 或者打开
   抽屉手动改日期，非常反直觉。 */
export const UNSCHEDULE_KEY = '@tray';

export function useCalendarDnd({ onScheduleTask, onUnscheduleTask }) {
  const [draggingTaskId, setDraggingTaskId] = useState(null);
  const [dropTarget, setDropTarget] = useState(null);
  // dragleave 会在指针掠过格子里任何一个子元素时疯狂触发，必须靠
  // relatedTarget 判断「是不是还在同一个格子里」，否则高亮会一直闪。
  const targetRef = useRef(null);
  targetRef.current = dropTarget;

  const handleDragStart = useCallback((event, taskId) => {
    event.dataTransfer.setData('taskId', taskId);
    // 不写 effectAllowed 的话 Safari 会显示禁止拖放的圆圈光标。
    event.dataTransfer.effectAllowed = 'move';
    setDraggingTaskId(taskId);
  }, []);

  const clearDragState = useCallback(() => {
    setDraggingTaskId(null);
    setDropTarget(null);
  }, []);

  const handleDragEnter = useCallback((event, dateStr) => {
    event.preventDefault();
    setDropTarget(dateStr);
  }, []);

  const handleDragOver = useCallback((event, dateStr) => {
    event.preventDefault();
    // 没有这一行，光标显示成禁止形态，用户会以为这里放不下。
    event.dataTransfer.dropEffect = 'move';
    setDropTarget((prev) => (prev === dateStr ? prev : dateStr));
  }, []);

  const handleDragLeave = useCallback((event, dateStr) => {
    // 指针只是从格子的标题移到了里面的某条日程上 —— 这不是离开，别撤高亮。
    const related = event.relatedTarget;
    if (related && event.currentTarget.contains(related)) return;
    setDropTarget((prev) => (prev === dateStr ? null : prev));
  }, []);

  const handleDrop = useCallback(
    async (event, dateStr) => {
      event.preventDefault();
      event.stopPropagation();
      const taskId = event.dataTransfer.getData('taskId');
      setDropTarget(null);
      setDraggingTaskId(null);
      if (!taskId) return;
      // 同一个任务同一天不用跑一次 PATCH，省掉一次无谓的写入和闪烁。
      if (dateStr === UNSCHEDULE_KEY) {
        await onUnscheduleTask(taskId);
      } else {
        await onScheduleTask(taskId, dateStr);
      }
    },
    [onScheduleTask, onUnscheduleTask],
  );

  return {
    draggingTaskId,
    dropTarget,
    isDragging: draggingTaskId != null,
    dragProps: {
      onDragEnter: handleDragEnter,
      onDragOver: handleDragOver,
      onDragLeave: handleDragLeave,
      onDrop: handleDrop,
    },
    handleDragStart,
    handleDragEnd: clearDragState,
  };
}
