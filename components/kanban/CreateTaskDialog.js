'use client';

import React, { useCallback, useState } from 'react';
import { useToast } from '@/components/ui/Toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { TASK_PRIORITIES, TASK_STATUSES } from '@/lib/domain';

/**
 * 新建任务的弹窗。
 *
 * 以前全站没有任何新建任务的入口（/api/tasks 只有 GET），看板上的卡片
 * 全部是会议 pipeline 抽出来的 Proposed。用户想自己记一条待办，只能去
 * vault 手写 markdown。这个弹窗把 POST 入口摆在看板上。
 *
 * 提交后乐观插入列表：不等 mutate() 回来，卡片先出现。请求失败会回滚并
 * 用 Toast 说明原因，不静默吞掉。
 */
export default function CreateTaskDialog({
  open,
  onClose,
  onCreated,
  projects = [],
}) {
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [status, setStatus] = useState('Todo');
  const [priority, setPriority] = useState('Medium');
  const [whenDate, setWhenDate] = useState('');
  const [project, setProject] = useState('all');
  const [domain, setDomain] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const reset = useCallback(() => {
    setTitle('');
    setStatus('Todo');
    setPriority('Medium');
    setWhenDate('');
    setProject('all');
    setDomain('');
    setError(null);
  }, []);

  const handleClose = () => {
    reset();
    onClose();
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) {
      setError('请填写任务标题');
      return;
    }

    setSaving(true);
    setError(null);

    // 插入一个临时卡片，id 前缀标出它是乐观产物
    const tempId = `temp-${Date.now()}`;
    const optimistic = {
      id: tempId,
      title: trimmed,
      status,
      priority,
      whenDate: whenDate
        ? new Date(`${whenDate}T12:00:00`).toISOString()
        : null,
      project: project === 'all' ? null : project,
      domain: domain || null,
      people: [],
      courses: [],
      optimistic: true,
    };
    onCreated?.(optimistic);

    try {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: trimmed,
          status,
          priority,
          whenDate: whenDate || null,
          project: project === 'all' ? null : project,
          domain: domain || null,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `创建失败（HTTP ${res.status}）`);
      }

      const created = await res.json();
      onCreated?.(created, { replaceId: tempId });
      toast.success({ title: '已创建任务', description: trimmed });
      reset();
      onClose();
    } catch (err) {
      // 撤掉那张乐观卡片，否则界面上会留一条根本没创建成功的任务
      onCreated?.(null, { revertId: tempId });
      const message = err.message || '创建失败';
      setError(message);
      toast.error({ title: '创建任务失败', description: message });
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="space-y-1.5">
        <label
          htmlFor="create-task-title"
          className="block text-xs font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]"
        >
          标题
        </label>
        <Input
          id="create-task-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="要做什么？"
          autoFocus
          maxLength={200}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label
            htmlFor="create-task-status"
            className="block text-xs font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]"
          >
            状态
          </label>
          <Select
            id="create-task-status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            {TASK_STATUSES.filter((s) => s !== 'Archived').map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="create-task-priority"
            className="block text-xs font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]"
          >
            优先级
          </label>
          <Select
            id="create-task-priority"
            value={priority}
            onChange={(e) => setPriority(e.target.value)}
          >
            {TASK_PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="create-task-when"
            className="block text-xs font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]"
          >
            日期
          </label>
          <Input
            id="create-task-when"
            type="date"
            value={whenDate}
            onChange={(e) => setWhenDate(e.target.value)}
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="create-task-project"
            className="block text-xs font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]"
          >
            项目
          </label>
          <Select
            id="create-task-project"
            value={project}
            onChange={(e) => setProject(e.target.value)}
          >
            <option value="all">无</option>
            {projects.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </Select>
        </div>
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="create-task-domain"
          className="block text-xs font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]"
        >
          领域
        </label>
        <Input
          id="create-task-domain"
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="选填，例如 study / life"
        />
      </div>

      {error && (
        <p className="rounded-lg bg-[color:color-mix(in_srgb,var(--error)_12%,transparent)] px-3 py-2 text-xs text-[var(--error)]">
          {error}
        </p>
      )}

      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          onClick={handleClose}
          disabled={saving}
        >
          取消
        </Button>
        <Button type="submit" disabled={saving || !title.trim()}>
          {saving ? '创建中…' : '创建'}
        </Button>
      </div>
    </form>
  );
}
