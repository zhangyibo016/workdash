'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Cog } from 'lucide-react';

// 会议页的模型设置（控制台「WorkDash 会议摘要」区的精简版）：
// 只切这三个槽位用哪个模型变量，变量与密钥的增删仍去控制台。
// 敏感数据（API 密钥、完整接口地址）不会传到这个页面。

const SELECT_CLS =
  'w-full rounded-lg border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] bg-[var(--bg-tertiary)] px-2 py-1.5 text-sm outline-none focus:border-[var(--accent)]';

export default function ModelSettings() {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(null);
  const [draft, setDraft] = useState({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const [loadError, setLoadError] = useState(false);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch('/api/meetings/model-settings');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      setState(data);
      setLoadError(false);
      setDraft((d) => (Object.keys(d).length ? d : initialDraft(data)));
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    if (open && !state) fetchState();
  }, [open, state, fetchState]);

  function initialDraft(data) {
    const next = {};
    for (const slot of data.slots || []) {
      next[slot.id] = { var: slot.var || '', model: slot.model || '' };
    }
    return next;
  }

  function setSlot(slotId, patch) {
    setDraft((d) => ({ ...d, [slotId]: { ...(d[slotId] || {}), ...patch } }));
    setMessage(null);
  }

  async function save() {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch('/api/meetings/model-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slots: draft }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
      setState(data);
      setDraft(initialDraft(data));
      setMessage({ ok: true, text: '已保存，立即生效（无需重启）' });
    } catch (e) {
      setMessage({ ok: false, text: '保存失败：' + e.message });
    } finally {
      setSaving(false);
    }
  }

  const dirty =
    state &&
    (state.slots || []).some(
      (slot) =>
        !draft[slot.id] ||
        (draft[slot.id].var || '') !== (slot.var || '') ||
        (draft[slot.id].model || '') !== (slot.model || ''),
    );

  const variables = (state && state.variables) || [];
  // Keep ASR/TTS-only variables out of the meeting-summary picker. They are
  // valid for the dedicated ASR slot below, but not as chat models.
  const audioVar = (x) =>
    /(^|[-_/])(asr|tts)($|[-_/])/i.test(String(x.id || '')) ||
    /(^|[-_/])(asr|tts)($|[-_/])/i.test(String(x.model || ''));
  const textVariables = variables.filter((x) => !audioVar(x));
  const magpieId =
    (variables.find((x) => x.id === 'magpie-workdash') || {}).id ||
    (variables.find((x) => /magpie/i.test(x.id) && !/gbrain|hermes/i.test(x.id)) || {}).id ||
    '';
  const asrChoices = [{ value: '', label: '本机 SenseVoice（直连，免费）' }];
  if (magpieId) {
    asrChoices.push({
      value: `${magpieId}|local-asr/sensevoice-small`,
      label: 'Magpie 本地 SenseVoice（经网关）',
    });
  }
  for (const x of variables) {
    if (!/stepfun/i.test(String(x.host || ''))) continue;
    const models = Array.isArray(x.models) ? x.models : [];
    const model =
      models.find((m) => /asr/i.test(m) && !/tts|chat|realtime/i.test(m)) ||
      (/asr/i.test(String(x.model || '')) ? x.model : '');
    if (!model) continue;
    asrChoices.push({
      value: `${x.id}|${model}`,
      label: `${x.label || x.id} · ${model}`,
    });
  }

  return (
    <section className="rounded-2xl bg-[var(--bg-secondary)] border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full px-4 py-3 flex items-center justify-between gap-2 text-left"
      >
        <span className="flex items-center gap-2 text-sm font-medium">
          <Cog className="w-4 h-4 text-[var(--text-secondary)]" />
          模型设置
          {state && (
            <span className="text-xs font-normal text-[var(--text-secondary)]">
              {state.slots.filter((s) => s.current).length}/{state.slots.length} 个槽位已配置
            </span>
          )}
        </span>
        {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
      </button>

      {open && (
        <div className="px-4 pb-4 space-y-4">
          {loadError && (
            <div className="text-xs text-red-400">
              模型设置加载失败，请确认服务正常后刷新重试。
            </div>
          )}

          {state &&
            (state.slots || []).map((slot) => {
              const ref = draft[slot.id] || { var: slot.var, model: slot.model };
              const v = (state.variables || []).find((x) => x.id === ref.var) || null;
              const modelChoices = v ? v.models : [];
              return (
                <div key={slot.id} className="space-y-1.5">
                  <div className="text-sm font-medium">
                    {slot.label}
                    {slot.desc ? (
                      <span className="text-xs font-normal text-[var(--text-secondary)]"> · {slot.desc}</span>
                    ) : null}
                  </div>
                  {slot.kind === 'asr' ? (
                    <select
                      className={SELECT_CLS}
                      value={
                        ref.var || ref.model
                          ? `${ref.var || ''}|${ref.model || ''}`
                          : ''
                      }
                      onChange={(e) => {
                        const [varId, model] = String(e.target.value || '').split('|');
                        setSlot(slot.id, { var: varId || '', model: model || '' });
                      }}
                    >
                      {asrChoices.map((choice) => (
                        <option key={choice.value} value={choice.value}>
                          {choice.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <div className={modelChoices.length > 1 ? 'grid grid-cols-1 sm:grid-cols-2 gap-2' : ''}>
                      <select
                        className={SELECT_CLS}
                        value={ref.var || ''}
                        onChange={(e) => setSlot(slot.id, { var: e.target.value, model: '' })}
                      >
                        <option value="">
                          {slot.id === 'light' ? '跟随「会议摘要」' : '沿用 .env 的 MEETING_LLM_*'}
                        </option>
                        {textVariables.map((x) => (
                          <option key={x.id} value={x.id}>
                            {(x.label || x.id) + (x.host ? ' · ' + x.host : '') + (x.model ? ' / ' + x.model : '')}
                          </option>
                        ))}
                      </select>
                      {modelChoices.length > 1 ? (
                        <select
                          className={SELECT_CLS}
                          value={ref.model || ''}
                          onChange={(e) => setSlot(slot.id, { model: e.target.value })}
                        >
                          <option value="">细分模型：默认（{v.model}）</option>
                          {modelChoices.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      ) : null}
                    </div>
                  )}
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {slot.current
                      ? '当前：' + slot.current
                      : slot.id === 'light'
                        ? '未选择：轻任务跟随「会议摘要」'
                        : slot.kind === 'asr'
                          ? '未选择：使用本机 SenseVoice'
                          : '未设置：沿用 .env 里的 MEETING_LLM_*'}
                  </div>
                </div>
              );
            })}

          {state && (
            <div className="flex items-center justify-between gap-3 pt-1">
              <div className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
                接口与密钥来自所选变量，密钥不会传到本页面；增删变量请到控制台「模型管理」。
              </div>
              <button
                type="button"
                onClick={save}
                disabled={saving || !dirty}
                className="shrink-0 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-sm text-white disabled:opacity-40"
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          )}

          {message && (
            <div className={'text-xs ' + (message.ok ? 'text-green-400' : 'text-red-400')}>
              {message.text}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
