'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  Check,
  Loader2,
  Plus,
  Search,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';

function toTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  return Number.isNaN(ms) ? null : ms;
}

function formatTime(value) {
  const ms = toTimestamp(value);
  if (ms == null) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

function formatRange(start, end) {
  const startText = formatTime(start);
  const endMs = toTimestamp(end);
  if (!startText || endMs == null) return startText;
  const endText = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(endMs));
  return `${startText}–${endText}`;
}

function statusLabel(person) {
  const suffix = person.optional ? ' · 可选' : '';
  switch (person.responseStatus) {
    case 'accepted':
      return `已接受${suffix}`;
    case 'tentative':
      return `待定${suffix}`;
    case 'declined':
      return `已拒绝${suffix}`;
    case 'needsaction':
      return `未回复${suffix}`;
    default:
      return `已邀请${suffix}`;
  }
}

function sourceLabel(candidate) {
  return candidate?.source === 'dingtalk_chat' ? '钉钉消息' : '钉钉日程';
}

function confidenceLabel(confidence) {
  if (confidence === 'high') return '高匹配';
  if (confidence === 'medium') return '中匹配';
  return '低匹配';
}

function confidenceClass(confidence) {
  if (confidence === 'high') return 'text-[var(--success)]';
  if (confidence === 'medium') return 'text-[var(--warning)]';
  return 'text-[var(--text-muted)]';
}

function modelFitLabel(fit) {
  if (fit === 'high') return '模型：更像';
  if (fit === 'medium') return '模型：可能';
  if (fit === 'low') return '模型：不像';
  return '模型判断';
}

function PersonRow({ person, checked, disabled, onToggle, onCreate }) {
  const unknown = person.known === false;
  return (
    <div className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[var(--surface-container-highest)]">
      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled || unknown || person.responseStatus === 'declined'}
          onChange={onToggle}
          className="h-3.5 w-3.5"
        />
        <span className="min-w-0 flex-1 truncate text-xs text-[var(--text-primary)]">
          {person.displayName}
        </span>
      </label>
      {unknown ? (
        <button
          type="button"
          onClick={() => onCreate?.(person.displayName)}
          disabled={disabled}
          className="shrink-0 text-[0.65rem] text-[var(--primary)] hover:underline"
        >
          新建
        </button>
      ) : (
        <span className="shrink-0 text-[0.65rem] text-[var(--text-muted)]">
          {statusLabel(person)}
        </span>
      )}
    </div>
  );
}

export default function CalendarContextCard({
  at,
  durationMs = 60 * 60 * 1000,
  onApply,
  onClear,
  disabled = false,
}) {
  const atMs = useMemo(() => toTimestamp(at), [at]);
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState('');
  const [candidates, setCandidates] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [checked, setChecked] = useState(() => new Set());
  const [extraPeople, setExtraPeople] = useState([]);
  const [appliedCount, setAppliedCount] = useState(0);
  const [applied, setApplied] = useState(false);
  const [showPeople, setShowPeople] = useState(false);
  const [peopleQuery, setPeopleQuery] = useState('');
  const [people, setPeople] = useState([]);
  const [peopleLoading, setPeopleLoading] = useState(false);
  const [showNewPerson, setShowNewPerson] = useState(false);
  const [newPersonName, setNewPersonName] = useState('');
  const [newPersonSlug, setNewPersonSlug] = useState('');
  const [newPersonError, setNewPersonError] = useState('');
  const [newPersonSaving, setNewPersonSaving] = useState(false);
  const appliedRef = useRef(false);

  const selectedCandidate = candidates.find(
    (candidate) => candidate.id === selectedId,
  );

  const visibleAttendees = (selectedCandidate?.attendees || []).filter(
    (person) => !person.self,
  );

  useEffect(() => {
    if (atMs == null) {
      setStatus('idle');
      setCandidates([]);
      setSelectedId('');
      setChecked(new Set());
      setExtraPeople([]);
      setAppliedCount(0);
      appliedRef.current = false;
      return undefined;
    }

    let cancelled = false;
    setStatus('loading');
    setError('');
    setSelectedId('');
    setChecked(new Set());
    setExtraPeople([]);
    setApplied(false);
    setAppliedCount(0);
    appliedRef.current = false;

    const params = new URLSearchParams({
      at: new Date(atMs).toISOString(),
      durationMs: String(Math.max(0, Number(durationMs) || 0)),
    });
    fetch(`/api/meetings/calendar-context?${params.toString()}`)
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data.candidates) ? data.candidates : [];
        setCandidates(list);
        setStatus('ready');
        if (data.degraded) {
          setError(data.error || '钉钉日历暂时读不到，仍可手动选择参会人');
        }
        const auto = list.find((candidate) => candidate.id === data.autoSelectId);
        if (auto) {
          setSelectedId(auto.id);
          setChecked(
            new Set(
              auto.attendees
                .filter((person) => person.defaultSelected)
                .map((person) => person.displayName),
            ),
          );
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setStatus('error');
        setError(err?.message || '读取日历时出错，仍可手动选择参会人');
      });

    return () => {
      cancelled = true;
    };
  }, [atMs, durationMs]);

  useEffect(() => {
    if (!showPeople) return undefined;
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (cancelled) return;
      setPeopleLoading(true);
      try {
        const params = new URLSearchParams({
          q: peopleQuery.trim(),
          limit: '30',
        });
        const res = await fetch(`/api/meetings/people?${params.toString()}`);
        const data = await res.json();
        if (!cancelled) setPeople(Array.isArray(data.people) ? data.people : []);
      } catch {
        if (!cancelled) setPeople([]);
      } finally {
        if (!cancelled) setPeopleLoading(false);
      }
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [showPeople, peopleQuery]);

  function commit(names, extras = extraPeople, candidate = selectedCandidate) {
    const attendees = [
      ...new Set(
        [...names, ...extras]
          .map((name) => String(name || '').trim())
          .filter(Boolean),
      ),
    ];
    onApply?.({
      title: candidate?.summary || '',
      attendees,
      event: candidate || null,
    });
    appliedRef.current = true;
    setApplied(true);
    setAppliedCount(attendees.length);
  }

  function selectCandidate(id) {
    const candidate = candidates.find((item) => item.id === id) || null;
    setSelectedId(id);
    setChecked(
      new Set(
        (candidate?.attendees || [])
          .filter((person) => person.defaultSelected)
          .map((person) => person.displayName),
      ),
    );
    setExtraPeople([]);
    setApplied(false);
    setAppliedCount(0);
    appliedRef.current = false;
  }

  function toggleAttendee(person) {
    if (person.known === false) return;
    const next = new Set(checked);
    if (next.has(person.displayName)) next.delete(person.displayName);
    else next.add(person.displayName);
    setChecked(next);
    if (appliedRef.current) commit(next);
  }

  function addPerson(name) {
    const clean = String(name || '').trim();
    if (!clean) return;
    const next = [...new Set([...extraPeople, clean])];
    setExtraPeople(next);
    if (appliedRef.current) commit(checked, next);
  }

  function removePerson(name) {
    const next = extraPeople.filter((person) => person !== name);
    setExtraPeople(next);
    if (appliedRef.current) commit(checked, next);
  }

  function openNewPerson(name = '') {
    setShowPeople(true);
    setShowNewPerson(true);
    setNewPersonName(name);
    setNewPersonSlug('');
    setNewPersonError('');
  }

  async function createPerson(event) {
    event.preventDefault();
    const displayName = newPersonName.trim();
    if (!displayName) {
      setNewPersonError('请填写姓名');
      return;
    }
    setNewPersonSaving(true);
    setNewPersonError('');
    try {
      const res = await fetch('/api/meetings/people', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName,
          slug: newPersonSlug.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '新建人物失败');
      const person = data.person;
      if (person?.displayName) {
        addPerson(person.displayName);
        setPeople((prev) =>
          prev.some((item) => item.name === person.name)
            ? prev
            : [...prev, person],
        );
      }
      setShowNewPerson(false);
      setNewPersonName('');
      setNewPersonSlug('');
      setNewPersonError('');
    } catch (err) {
      setNewPersonError(err?.message || '新建人物失败');
    } finally {
      setNewPersonSaving(false);
    }
  }

  function clearEvent() {
    setSelectedId('');
    setChecked(new Set());
    setExtraPeople([]);
    setApplied(false);
    setAppliedCount(0);
    appliedRef.current = false;
    onClear?.();
  }

  const selectedNames = [
    ...new Set([...checked, ...extraPeople]),
  ];
  const selfPerson = (selectedCandidate?.attendees || []).find(
    (person) => person.self,
  );
  const selfName = selfPerson?.displayName || null;
  const selfCanonicalName = selfPerson?.canonicalName || null;
  const peopleResults = people.filter((person) => {
    const label = person.displayName || person.name;
    return (
      label !== selfName &&
      person.name !== selfCanonicalName &&
      !selectedNames.includes(label) &&
      !extraPeople.includes(label)
    );
  });

  if (atMs == null) {
    return (
      <div className="rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-3 py-2 text-[0.72rem] text-[var(--text-muted)]">
        选好录音时间后，会按时间自动找钉钉日程并带出参会人。
      </div>
    );
  }

  return (
    <div className="rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)]">
      <div className="flex items-start gap-2 border-b border-[var(--outline)] px-3 py-2">
        <CalendarDays
          size={15}
          className="mt-0.5 shrink-0 text-[var(--text-secondary)]"
        />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            日程预填
          </div>
          <div className="text-[0.68rem] text-[var(--text-muted)]">
            从钉钉日程或当天的聊天公告带出时间、主题和参会人；确认后仍可修改，笔记标题仍由转写生成。
          </div>
        </div>
        {status === 'loading' && (
          <Loader2
            size={14}
            className="mt-0.5 animate-spin text-[var(--text-muted)]"
          />
        )}
      </div>

      <div className="space-y-3 px-3 py-3">
        {status === 'loading' && (
          <p className="text-xs text-[var(--text-secondary)]">正在查日程…</p>
        )}

        {error && (
          <div className="flex items-start gap-2 rounded-md border border-[var(--warning)]/40 bg-[var(--warning)]/5 px-2 py-1.5 text-[0.68rem] text-[var(--warning)]">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {status === 'ready' && candidates.length === 0 && (
          <p className="text-xs text-[var(--text-secondary)]">
            没有找到匹配的日程。可以从人物库手动选择参会人。
          </p>
        )}

        {candidates.length > 0 && (
          <div className="space-y-2">
            <label className="block text-[0.68rem] font-medium text-[var(--text-muted)]">
              找到的日程
            </label>
            <select
              value={selectedId}
              onChange={(event) => selectCandidate(event.target.value)}
              disabled={disabled}
              className="w-full rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--primary)]"
            >
              <option value="">不选日程，手动添加参会人</option>
              {candidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.source === 'dingtalk_chat' ? '［钉钉消息］' : ''}
                  {candidate.summary || '未命名日程'} ·{' '}
                  {formatRange(candidate.start, candidate.end)} ·{' '}
                  {confidenceLabel(candidate.confidence)}
                </option>
              ))}
            </select>
          </div>
        )}

        {selectedCandidate && (
          <div className="space-y-2 rounded-md border border-[var(--outline)] bg-[var(--surface-container-low)] px-2.5 py-2">
            <div className="flex flex-wrap items-start justify-between gap-1">
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {selectedCandidate.summary || '未命名日程'}
              </div>
              <span
                className={`text-[0.65rem] ${confidenceClass(selectedCandidate.confidence)}`}
              >
                {confidenceLabel(selectedCandidate.confidence)}
              </span>
            </div>
            <div className="space-y-0.5 text-[0.68rem] text-[var(--text-muted)]">
              <div>
                <span className="rounded bg-[var(--surface-container-highest)] px-1.5 py-0.5 text-[0.62rem]">
                  {sourceLabel(selectedCandidate)}
                </span>{' '}
                {formatRange(selectedCandidate.start, selectedCandidate.end)}
              </div>
              {selectedCandidate.location && (
                <div>{selectedCandidate.location}</div>
              )}
              {selectedCandidate.organizer && (
                <div>组织者：{selectedCandidate.organizer}</div>
              )}
            </div>
            {selectedCandidate.source === 'dingtalk_chat' && (
              <p className="text-[0.68rem] text-[var(--text-secondary)]">
                这是从聊天公告里识别出的日程，只提供时间、主题和地点；参会人请从人物库确认。
              </p>
            )}
            {selectedCandidate.kind === 'personal_block' && (
              <p className="text-[0.68rem] text-[var(--warning)]">
                这是只有你自己的个人日程，只作为主题提示，不作为会议。
              </p>
            )}
            {selectedCandidate.reasons?.length > 0 && (
              <p className="text-[0.65rem] text-[var(--text-muted)]">
                {selectedCandidate.reasons.join('；')}
              </p>
            )}
            {selectedCandidate.modelReason && (
              <p className="text-[0.65rem] text-[var(--text-secondary)]">
                {`${modelFitLabel(selectedCandidate.modelFit)}：${selectedCandidate.modelReason}`}
              </p>
            )}
          </div>
        )}

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[0.68rem] font-medium text-[var(--text-muted)]">
              参会人（可修改）
            </span>
            {applied && (
              <span className="flex items-center gap-1 text-[0.65rem] text-[var(--success)]">
                <Check size={12} />
                {appliedCount > 0
                  ? `已应用 ${appliedCount} 人`
                  : '已确认无人参会'}
              </span>
            )}
          </div>

          {visibleAttendees.length > 0 ? (
            <div className="space-y-0.5">
              {visibleAttendees.map((person) => (
                <PersonRow
                  key={person.displayName}
                  person={person}
                  checked={checked.has(person.displayName)}
                  disabled={disabled}
                  onToggle={() => toggleAttendee(person)}
                  onCreate={openNewPerson}
                />
              ))}
            </div>
          ) : (
            <p className="text-[0.68rem] text-[var(--text-muted)]">
              {selectedCandidate?.source === 'dingtalk_chat'
                ? '聊天公告没有参会人名单；可以从人物库添加。'
                : '暂无日程里的其他参与者；可以从人物库添加。'}
            </p>
          )}

          {extraPeople.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-1">
              {extraPeople.map((name) => (
                <span
                  key={name}
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-container-highest)] px-2 py-0.5 text-[0.68rem] text-[var(--text-primary)]"
                >
                  {name}
                  <button
                    type="button"
                    onClick={() => removePerson(name)}
                    disabled={disabled}
                    className="text-[var(--text-muted)] hover:text-[var(--error)]"
                    aria-label={`移除 ${name}`}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setShowPeople((value) => !value)}
              disabled={disabled}
              className="inline-flex items-center gap-1 text-[0.68rem] text-[var(--primary)] hover:underline disabled:opacity-50"
            >
              <Plus size={12} />
              添加其他人
            </button>
            <button
              type="button"
              onClick={() => openNewPerson('')}
              disabled={disabled}
              className="inline-flex items-center gap-1 text-[0.68rem] text-[var(--primary)] hover:underline disabled:opacity-50"
            >
              新建人物
            </button>
          </div>
        </div>

        {showPeople && (
          <div className="space-y-1 rounded-md border border-[var(--outline)] bg-[var(--surface-container-low)] p-2">
            <div className="flex items-center gap-1.5 rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2 py-1">
              <Search size={12} className="text-[var(--text-muted)]" />
              <input
                value={peopleQuery}
                onChange={(event) => setPeopleQuery(event.target.value)}
                placeholder="搜索人物库"
                disabled={disabled}
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
              {peopleLoading && (
                <Loader2
                  size={12}
                  className="animate-spin text-[var(--text-muted)]"
                />
              )}
            </div>
            <div className="max-h-40 space-y-0.5 overflow-y-auto">
              {peopleResults.map((person) => (
                <button
                  key={person.name}
                  type="button"
                  onClick={() => addPerson(person.displayName || person.name)}
                  disabled={disabled}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--surface-container-highest)]"
                >
                  <span className="min-w-0 flex-1 truncate">
                    {person.displayName || person.name}
                  </span>
                  {person.aliases?.length > 0 && (
                    <span className="shrink-0 truncate text-[0.62rem] text-[var(--text-muted)]">
                      {person.aliases.slice(0, 2).join(' / ')}
                    </span>
                  )}
                </button>
              ))}
              {!peopleLoading && peopleResults.length === 0 && (
                <p className="px-2 py-1 text-[0.68rem] text-[var(--text-muted)]">
                  没有匹配的人物。可以点上方“新建人物”创建。
                </p>
              )}
            </div>
          </div>
        )}

        {showNewPerson && (
          <form
            onSubmit={createPerson}
            className="space-y-2 rounded-md border border-[var(--outline)] bg-[var(--surface-container-low)] p-2"
          >
            <div className="text-[0.68rem] font-medium text-[var(--text-primary)]">
              新建人物
            </div>
            <input
              value={newPersonName}
              onChange={(event) => setNewPersonName(event.target.value)}
              placeholder="姓名，如：王六"
              disabled={newPersonSaving}
              className="w-full rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-1 focus:ring-[var(--primary)]"
            />
            <input
              value={newPersonSlug}
              onChange={(event) => setNewPersonSlug(event.target.value)}
              placeholder="英文名/文件名，可选，如 wang-xindan"
              disabled={newPersonSaving}
              className="w-full rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-1 focus:ring-[var(--primary)]"
            />
            {newPersonError && (
              <p className="text-[0.68rem] text-[var(--error)]">{newPersonError}</p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setShowNewPerson(false)}
                disabled={newPersonSaving}
                className="h-7 text-[0.68rem]"
              >
                取消
              </Button>
              <Button
                type="submit"
                disabled={newPersonSaving || !newPersonName.trim()}
                className="h-7 text-[0.68rem]"
              >
                {newPersonSaving ? '创建中…' : '创建并添加'}
              </Button>
            </div>
          </form>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {selectedCandidate && (
            <Button
              type="button"
              variant="outline"
              onClick={clearEvent}
              disabled={disabled}
              className="h-7 text-[0.68rem]"
            >
              不是这个日程
            </Button>
          )}
          <Button
            type="button"
            onClick={() => commit(checked)}
            disabled={disabled}
            className="h-7 text-[0.68rem]"
          >
            {selectedNames.length ? '应用参会人' : '确认无人参会'}
          </Button>
        </div>
      </div>
    </div>
  );
}