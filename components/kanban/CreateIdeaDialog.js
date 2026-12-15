'use client';

import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { IDEA_BOARD_STATUSES, IDEA_SCORES } from '@/lib/domain';

/**
 * 手动新建灵感。
 *
 * 这个入口之前不存在：Ideas 看板上的卡片全部来自会议 pipeline，用户
 * 想到了什么只能先去开一次会议、或者去 Obsidian 手写一条 note 再等索引器
 * 扫到。「想到一个点子」和「把它记下来」之间隔着一整套会议流程，这是最
 * 没必要的一道坎。
 *
 * 乐观插入：点提交后立刻在目标列插一张临时卡片，成功换成真实记录，
 * 失败把它撤掉。CreateTaskDialog 是同一个模式。
 */
const SCORE_OPTIONS = [
  { value: '', label: '未评' },
  ...IDEA_SCORES.map((score) => ({ value: score, label: score })),
];

export default function CreateIdeaDialog({
  open,
  onClose,
  onCreated,
  domains = [],
}) {
  const [title, setTitle] = useState('');
  const [status, setStatus] = useState('captured');
  const [domain, setDomain] = useState('');
  const [impact, setImpact] = useState('');
  const [effort, setEffort] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  // 打开时重置成默认值 —— 上一次填了一半的内容不该留在表单里。
  useEffect(() => {
    if (!open) return;
    setTitle('');
    setStatus('captured');
    setDomain('');
    setImpact('');
    setEffort('');
    setNotes('');
    setError(null);
  }, [open]);

  const reset = () => {
    setTitle('');
    setStatus('captured');
    setDomain('');
    setImpact('');
    setEffort('');
    setNotes('');
    setError(null);
  };

  const submit = async (event) => {
    event.preventDefault();
    if (saving) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('先写一句标题');
      return;
    }

    setSaving(true);
    setError(null);

    // 临时 id 用 create 标记，方便失败时精确撤掉、不误伤真实记录。
    const tempId = `create-${Date.now()}`;
    const canonicalStatus =
      IDEA_BOARD_STATUSES.find((option) => option.value === status)?.label ||
      'Exploring';
    onCreated?.(
      {
        id: tempId,
        title: trimmedTitle,
        status: canonicalStatus,
        domain: domain || null,
        impact: impact || null,
        effort: effort || null,
        notes: notes || null,
        pending: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      { replaceId: tempId },
    );

    try {
      const res = await fetch('/api/ideas', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: trimmedTitle,
          status: canonicalStatus,
          domain: domain || null,
          impact: impact || null,
          effort: effort || null,
          notes: notes || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      onCreated?.(data, { replaceId: tempId });
      reset();
      onClose?.();
    } catch (err) {
      // 把临时卡片撤掉，否则它会一直挂在列里假装保存成功了。
      onCreated?.(null, { revertId: tempId });
      setError(err.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form id="create-idea-form" onSubmit={submit} className="space-y-4">
      <div>
        <label
          htmlFor="idea-title"
          className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]"
        >
          想法
        </label>
        <Input
          id="idea-title"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="一句话说清这个想法"
          autoFocus
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
            放到哪一列
          </label>
          <Select
            aria-label="放到哪一列"
            value={status}
            onChange={(event) => setStatus(event.target.value)}
          >
            {IDEA_BOARD_STATUSES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <label
            htmlFor="idea-domain"
            className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]"
          >
            领域
          </label>
          <Input
            id="idea-domain"
            value={domain}
            onChange={(event) => setDomain(event.target.value)}
            placeholder="选填"
            list="idea-domain-options"
          />
          <datalist id="idea-domain-options">
            {domains.map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
        </div>
        <div>
          <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
            影响面
          </label>
          <Select
            aria-label="影响面"
            value={impact}
            onChange={(event) => setImpact(event.target.value)}
          >
            {SCORE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
            投入
          </label>
          <Select
            aria-label="投入"
            value={effort}
            onChange={(event) => setEffort(event.target.value)}
          >
            {SCORE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </div>
      </div>

      <div>
        <label
          htmlFor="idea-notes"
          className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]"
        >
          补充说明
        </label>
        <textarea
          id="idea-notes"
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          rows={3}
          placeholder="选填"
          className="w-full resize-none rounded-lg border border-[color:color-mix(in_srgb,var(--outline)_10%,transparent)] bg-[var(--surface-container-low)] px-3 py-2 text-sm text-[var(--text-primary)] outline-none transition-all focus:border-b-2 focus:border-b-[var(--primary)]"
        />
      </div>

      {error ? (
        <p className="animate-rise-in text-xs text-[var(--error)]">{error}</p>
      ) : null}
    </form>
  );
}
