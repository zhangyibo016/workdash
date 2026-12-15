'use client';

import React, { useEffect, useState } from 'react';
import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { toDateStr } from '@/lib/dates';

/* 日历上以前没有任何新建入口 —— 唯一能产生事件的是 Hermes 走 MCP 闸门。
   这个弹窗把「表单形状」（日期 + HH:mm 的时间选择器）提交给
   /api/calendar/local-events，由服务端转成带时区偏移的严格时间戳。
   不在客户端拼 ISO：那样会踩上 toISOString() 的 UTC 偏移坑，
   晚上 8 点新建的事件会落到第二天早上。 */

const FIELD_LABEL =
  'text-[0.72rem] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]';

function pad(n) {
  return String(n).padStart(2, '0');
}

function toClockValue(value, fallbackHours) {
  const d = value ? new Date(value) : null;
  if (!d || Number.isNaN(d.getTime())) return `${pad(fallbackHours)}:00`;
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function CreateEventDialog({
  open,
  onClose,
  date,
  editing,
  onSaved,
  onDeleted,
}) {
  const isEdit = Boolean(editing);
  const [summary, setSummary] = useState('');
  const [allDay, setAllDay] = useState(true);
  const [eventDate, setEventDate] = useState(
    () => date || toDateStr(new Date()),
  );
  const [startTime, setStartTime] = useState('09:00');
  const [endTime, setEndTime] = useState('10:00');
  const [location, setLocation] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  // 打开时重置成初始值。editing 的初始值必须从事件本身推导，
  // 不能靠 useState 的默认值 —— 那样第二次打开就会看到上一条的数据。
  useEffect(() => {
    if (!open) return;
    setError(null);
    if (editing) {
      const d = new Date(editing.startAt);
      setSummary(editing.summary || '');
      setAllDay(Boolean(editing.allDay));
      setEventDate(toDateStr(d));
      setStartTime(toClockValue(d, 9));
      setEndTime(toClockValue(editing.endAt, 10));
      setLocation(editing.location || '');
      setDescription(editing.description || '');
    } else {
      setSummary('');
      setAllDay(true);
      setEventDate(date || toDateStr(new Date()));
      setStartTime('09:00');
      setEndTime('10:00');
      setLocation('');
      setDescription('');
    }
  }, [open, editing, date]);

  const submit = async (event) => {
    event.preventDefault();
    if (saving) return;
    if (!summary.trim()) {
      setError('请填写标题');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const payload = {
        summary: summary.trim(),
        allDay,
        date: eventDate,
        startTime,
        endTime,
        location: location.trim() || null,
        description: description.trim() || null,
      };
      const res = await fetch('/api/calendar/local-events', {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          isEdit ? { ...payload, uid: editing.uid } : payload,
        ),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || '保存失败');
      }
      const data = await res.json();
      onSaved?.(data.event);
      onClose?.();
    } catch (err) {
      setError(err.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (saving || !editing) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/calendar/local-events?uid=${encodeURIComponent(editing.uid)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || '删除失败');
      }
      onDeleted?.(editing.uid);
      onClose?.();
    } catch (err) {
      setError(err.message || '删除失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={isEdit ? '编辑日程' : '新建日程'}
      description={
        isEdit
          ? '修改本地日程。钉钉同步过来的日程请到钉钉里改。'
          : '创建一条本地日程，存到你的 WorkDash 数据库里。'
      }
      dismissible
      footer={
        <>
          {isEdit && (
            <Button
              type="button"
              variant="ghost"
              onClick={remove}
              disabled={saving}
              className="text-[var(--error)]"
            >
              删除
            </Button>
          )}
          <div className="ml-auto flex gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={onClose}
              disabled={saving}
            >
              取消
            </Button>
            <Button type="submit" form="create-event-form" disabled={saving}>
              {saving ? '保存中…' : isEdit ? '保存' : '创建'}
            </Button>
          </div>
        </>
      }
    >
      <form id="create-event-form" onSubmit={submit} className="space-y-4">
        <label className="block space-y-1">
          <span className={FIELD_LABEL}>标题</span>
          <Input
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            placeholder="比如：牙医复查"
            autoFocus
          />
        </label>

        <label className="flex items-center gap-2 text-sm text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={allDay}
            onChange={(e) => setAllDay(e.target.checked)}
            className="h-4 w-4 rounded accent-[var(--accent)]"
          />
          全天
        </label>

        <label className="block space-y-1">
          <span className={FIELD_LABEL}>日期</span>
          <Input
            type="date"
            value={eventDate}
            onChange={(e) => setEventDate(e.target.value)}
            required
          />
        </label>

        {!allDay && (
          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className={FIELD_LABEL}>开始</span>
              <Input
                type="time"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                required
              />
            </label>
            <label className="block space-y-1">
              <span className={FIELD_LABEL}>结束</span>
              <Input
                type="time"
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
                required
              />
            </label>
          </div>
        )}

        <label className="block space-y-1">
          <span className={FIELD_LABEL}>地点（可选）</span>
          <Input
            value={location}
            onChange={(e) => setLocation(e.target.value)}
          />
        </label>

        <label className="block space-y-1">
          <span className={FIELD_LABEL}>备注（可选）</span>
          <Textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={3}
          />
        </label>

        {error && (
          <p
            role="alert"
            className="rounded-lg bg-[var(--error-container)] px-3 py-2 text-sm text-[var(--on-error-container)]"
          >
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
