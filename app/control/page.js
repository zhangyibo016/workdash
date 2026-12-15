'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

import VoiceprintClient from '@/components/voiceprint/VoiceprintClient';

const CARD_CLS =
  'rounded-2xl bg-[var(--bg-secondary)] border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)]';

const INPUT_CLS =
  'w-full rounded-xl border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] bg-[var(--bg-tertiary)] px-3 py-2.5 outline-none focus:border-[var(--accent)] text-sm';

const MAGPIE_WORKDASH = 'magpie-workdash';
const MAGPIE_GBRAIN = 'magpie';
const MAGPIE_HERMES = 'magpie-hermes';
const DEFAULT_MODEL = 'auto/deepseek-v4.1-flash';

const NATIVE_IDS = new Set([
  'asr',
  'filetrans',
  'asr_realtime',
  'tts_realtime',
]);

function isLlmSlot(slot) {
  return (
    !slot.kind ||
    slot.kind === 'llm' ||
    slot.id === 'ft_llm' ||
    slot.id === 'ft_judge'
  );
}

function hostOf(url) {
  try {
    return new URL(String(url)).host;
  } catch {
    return String(url || '');
  }
}

function fmtInt(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('zh-CN');
}

function fmtMoney(n, fx) {
  // Magpie's usage API reports USD; its UI converts with the CNY rate from
  // settings. Keep the same rule here so both screens show the same number.
  const v = Number(n) || 0;
  const rate = Number(fx?.rate) || 0;
  const cny = String(fx?.currency || '').toLowerCase() === 'cny' && rate > 0;
  const amount = cny ? v * rate : v;
  const digits =
    amount >= 1
      ? 2
      : amount > 0 && amount < 1e-3
        ? 1 - Math.floor(Math.log10(amount))
        : 3;
  return `${cny ? '¥' : '$'}${amount.toFixed(Math.max(0, digits))}`;
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i += 1;
  }
  return x.toFixed(x >= 100 ? 0 : 1) + ' ' + units[i];
}

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return s + 's';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return h + 'h ' + m + 'm';
  return m + 'm ' + (s % 60) + 's';
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function fmtClock(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function Card({ title, hint, right, children, className = '' }) {
  return (
    <section className={CARD_CLS + ' overflow-hidden ' + className}>
      {(title || right) && (
        <div className="px-4 py-3 flex items-start justify-between gap-3">
          <div>
            <div className="text-base font-medium">{title}</div>
            {hint && (
              <div className="text-xs text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                {hint}
              </div>
            )}
          </div>
          {right && (
            <div className="ml-2 shrink-0 text-right text-xs text-[var(--text-secondary)]">
              {right}
            </div>
          )}
        </div>
      )}
      <div className="px-4 pb-4 space-y-3">{children}</div>
    </section>
  );
}

function Stat({ label, value, sub, tone = '' }) {
  return (
    <div className="rounded-xl bg-[var(--bg-tertiary)] px-3 py-2.5 min-w-0">
      <div className="text-[10.5px] text-[var(--text-secondary)]">{label}</div>
      <div className={'text-lg font-semibold mt-0.5 truncate ' + tone}>
        {value}
      </div>
      {sub && (
        <div className="text-[10.5px] text-[var(--text-secondary)] mt-0.5 truncate">
          {sub}
        </div>
      )}
    </div>
  );
}

function Dot({ tone = 'muted', title }) {
  const cls =
    tone === 'ok'
      ? 'bg-green-500'
      : tone === 'warn'
        ? 'bg-yellow-500'
        : tone === 'bad'
          ? 'bg-red-500'
          : 'bg-[var(--text-tertiary)]';
  return (
    <span
      title={title}
      className={'inline-block h-2 w-2 rounded-full shrink-0 ' + cls}
    />
  );
}

function healthOf(model, catalog, kind = 'chat') {
  const m = String(model || '').trim();
  if (!m) return { tone: 'muted', text: '跟随默认' };
  if (m.startsWith('auto/')) {
    if (kind === 'embedding' || kind === 'rerank') {
      return { tone: 'bad', text: '此类模型不支持 auto/*，请选直接模型' };
    }
    const ok = (catalog?.aliases || []).some((a) => a.id === m);
    return ok
      ? { tone: 'ok', text: '自动路由（未探测）' }
      : { tone: 'bad', text: '自动路由别名不存在' };
  }
  const found = (catalog?.direct || []).find((x) => x.id === m);
  if (!found) return { tone: 'bad', text: '不在 Magpie 目录' };
  if (kind === 'embedding' && found.kind !== 'embedding') {
    return { tone: 'bad', text: '不是嵌入模型' };
  }
  if (kind === 'rerank' && found.kind !== 'rerank') {
    return { tone: 'bad', text: '不是重排序模型' };
  }
  if (kind === 'chat' && found.kind !== 'chat' && found.kind !== 'vision') {
    return { tone: 'bad', text: '不是文本模型' };
  }
  if (kind === 'vision' && !(found.modalities?.input || []).includes('image')) {
    return { tone: 'bad', text: '不是视觉模型' };
  }
  return { tone: 'ok', text: '可用' };
}

function ModelSelect({
  value,
  onChange,
  catalog,
  kind = 'chat',
  disabled = false,
}) {
  const direct = useMemo(() => {
    const all = catalog?.direct || [];
    if (kind === 'embedding') return all.filter((m) => m.kind === 'embedding');
    if (kind === 'rerank') return all.filter((m) => m.kind === 'rerank');
    if (kind === 'vision') {
      return all.filter(
        (m) =>
          m.kind !== 'embedding' &&
          m.kind !== 'rerank' &&
          (m.modalities?.input || []).includes('image'),
      );
    }
    return all.filter((m) => m.kind === 'chat' || m.kind === 'vision');
  }, [catalog, kind]);
  const aliases =
    kind === 'embedding' || kind === 'rerank'
      ? []
      : (catalog?.aliases || []).filter((a) => !/embedding|rerank/i.test(a.id));
  const known = new Set([
    ...aliases.map((a) => a.id),
    ...direct.map((m) => m.id),
  ]);
  const current = String(value || '').trim();
  const missing = current && !known.has(current);

  return (
    <select
      value={current}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className="w-full rounded-lg border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] bg-[var(--bg-tertiary)] px-2 py-1.5 text-sm outline-none focus:border-[var(--accent)] disabled:opacity-50"
    >
      <option value="">跟随默认 / 未单独指定</option>
      {missing && (
        <option value={current}>{current}（不在 Magpie 目录）</option>
      )}
      {aliases.length ? (
        <optgroup label="自动路由（auto/*）">
          {aliases.map((a) => (
            <option key={a.id} value={a.id}>
              {a.id} · {a.name}
            </option>
          ))}
        </optgroup>
      ) : null}
      <optgroup
        label={
          kind === 'embedding'
            ? '直接模型 · 嵌入'
            : kind === 'rerank'
              ? '直接模型 · 重排序'
              : '直接模型'
        }
      >
        {direct.map((m) => (
          <option key={m.id} value={m.id}>
            {m.id}
            {m.providerName ? ` · ${m.providerName}` : ''}
          </option>
        ))}
      </optgroup>
    </select>
  );
}

function RoleRow({
  label,
  desc,
  model,
  onChange,
  catalog,
  kind = 'chat',
  hint,
  disabled,
}) {
  const health = healthOf(model, catalog, kind);
  return (
    <div className="rounded-xl bg-[var(--bg-tertiary)]/60 border border-[color:color-mix(in_srgb,var(--outline-variant)_22%,transparent)] px-3 py-2.5">
      <div className="flex items-center gap-2">
        <Dot tone={health.tone} title={health.text} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium truncate">{label}</div>
          {desc && (
            <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
              {desc}
            </div>
          )}
        </div>
        <div className="shrink-0 text-[10.5px] text-[var(--text-secondary)]">
          {health.text}
        </div>
      </div>
      <div className="mt-2">
        <ModelSelect
          value={model}
          onChange={onChange}
          catalog={catalog}
          kind={kind}
          disabled={disabled}
        />
      </div>
      {hint && (
        <div className="text-[10.5px] text-[var(--text-secondary)] mt-1">
          {hint}
        </div>
      )}
    </div>
  );
}

function NativeRow({ label, desc, value, hint }) {
  return (
    <div className="rounded-xl bg-[var(--bg-tertiary)]/60 border border-[color:color-mix(in_srgb,var(--outline-variant)_22%,transparent)] px-3 py-2.5">
      <div className="flex items-center gap-2">
        <Dot
          tone={value ? 'ok' : 'muted'}
          title={value ? '已配置' : '未配置'}
        />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium truncate">{label}</div>
          {desc && (
            <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
              {desc}
            </div>
          )}
        </div>
        <div
          className="shrink-0 max-w-[45%] truncate text-[11px] font-mono text-[var(--text-secondary)]"
          title={value || ''}
        >
          {value || '未配置'}
        </div>
      </div>
      {hint && (
        <div className="text-[10.5px] text-[var(--text-secondary)] mt-1">
          {hint}
        </div>
      )}
    </div>
  );
}

function ChoiceRow({
  label,
  desc,
  value,
  options,
  onChange,
  hint,
  disabled = false,
}) {
  return (
    <div className="rounded-xl bg-[var(--bg-tertiary)]/60 border border-[color:color-mix(in_srgb,var(--outline-variant)_22%,transparent)] px-3 py-2.5">
      <div className="flex items-center gap-2">
        <Dot
          tone={value ? 'ok' : 'muted'}
          title={value ? '已配置' : '跟随默认'}
        />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium truncate">{label}</div>
          {desc && (
            <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
              {desc}
            </div>
          )}
        </div>
      </div>
      <div className="mt-2">
        <select
          value={value || ''}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          className="w-full rounded-lg border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] bg-[var(--bg-tertiary)] px-2 py-1.5 text-sm outline-none focus:border-[var(--accent)] disabled:opacity-50"
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      {hint && (
        <div className="text-[10.5px] text-[var(--text-secondary)] mt-1">
          {hint}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 校园中继（代理监视器）
// ============================================================================

function RelayStat({ label, value, sub }) {
  return (
    <div className="rounded-xl bg-[var(--bg-tertiary)] px-2.5 py-2 text-center min-w-0">
      <div className="text-[10.5px] text-[var(--text-secondary)]">{label}</div>
      <div className="text-sm font-medium mt-0.5 truncate">{value}</div>
      <div className="text-[10px] text-[var(--text-secondary)] mt-0.5 truncate">
        {sub}
      </div>
    </div>
  );
}

const RELAY_ISSUES = {
  'sync-agent-down': '本机代理进程未运行',
  'revtun-down': '反向隧道未运行',
  'ports-down': '代理端口没有全部监听',
};

function errText(payload, fallback) {
  const detail = payload && payload.detail;
  if (typeof detail === 'string') return detail;
  if (detail) return JSON.stringify(detail);
  return (payload && (payload.error || payload.message)) || fallback;
}

function LocalAsrCard() {
  const [data, setData] = useState(null);
  const [draft, setDraft] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/local-asr/settings', { cache: 'no-store' });
      const j = await r.json();
      setData(j);
      setDraft((prev) => prev || j.settings || null);
    } catch {
      setData({ ok: false, error: '本地 ASR 侧车不可达' });
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  const change = (key, value) => {
    setDraft((prev) => ({ ...(prev || {}), [key]: value }));
    setDirty(true);
    setNote(null);
  };

  const run = async (kind) => {
    if (!draft) return;
    setBusy(kind);
    setNote(null);
    try {
      const body =
        kind === 'reload'
          ? undefined
          : JSON.stringify(
              Object.fromEntries(
                Object.entries(draft).map(([k, v]) => [
                  k,
                  v === true || v === false ? v : Number(v),
                ]),
              ),
            );
      const r = await fetch('/api/local-asr/settings', {
        method: kind === 'reload' ? 'POST' : 'PATCH',
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body,
      });
      const j = await r.json();
      if (!r.ok || j.ok === false) {
        setNote({ tone: 'bad', text: errText(j, '操作失败') });
      } else if (kind === 'reload') {
        setNote({ tone: 'ok', text: '模型已卸载，下一条转写会重新加载。' });
        await load();
      } else {
        setData(j);
        setDraft(j.settings);
        setDirty(false);
        setNote({
          tone: 'ok',
          text: j.reload_needed
            ? '已保存。线程数变化，模型已卸载，下一条转写会重新加载（约 25 秒）。'
            : '已保存并生效。',
        });
      }
    } catch {
      setNote({ tone: 'bad', text: '请求失败，侧车可能未启动' });
    } finally {
      setBusy('');
    }
  };

  const health = data && data.health;
  const loaded = !!(health && health.loaded);
  const online = !!(data && data.ok);
  const vadOn = !!(draft && draft.vad_enabled);
  const speakers = (data && data.speakers) || [];

  const fields = [
    { key: 'num_threads', label: '推理线程', step: 1, unit: '线程' },
    {
      key: 'idle_unload_seconds',
      label: '空闲卸载',
      step: 60,
      unit: '秒（0 = 常驻）',
    },
    { key: 'vad_threshold', label: 'VAD 阈值', step: 0.05, unit: '越高越严格' },
    { key: 'vad_min_silence', label: '断句静音', step: 0.1, unit: '秒' },
    { key: 'vad_min_speech', label: '最短语音', step: 0.05, unit: '秒' },
    { key: 'vad_max_speech', label: '单段上限', step: 1, unit: '秒' },
  ];

  return (
    <Card
      title="本地语音侧车"
      hint="本机 SenseVoice 转写 + CAM++ 声纹。保存后立即生效，并写入宿主机 settings.json，重启不丢。"
      right={
        !data ? (
          '读取中…'
        ) : online ? (
          <span className="inline-flex items-center gap-1.5">
            <Dot tone={loaded ? 'ok' : 'muted'} />{' '}
            {loaded ? '模型已加载' : '待加载'}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-red-400">
            <Dot tone="bad" /> 未连接
          </span>
        )
      }
    >
      {!online && data ? (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-xs text-red-400">
          {errText(data, '本地 ASR 侧车不可达')}
        </div>
      ) : null}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Stat label="转写模型" value="SenseVoice" sub="small · int8" />
        <Stat
          label="推理线程"
          value={(draft && draft.num_threads) || '—'}
          sub="onnxruntime"
        />
        <Stat
          label="VAD 切段"
          value={vadOn ? '开启' : '关闭'}
          sub={vadOn ? 'Silero · 按停顿' : '固定 30 秒切片'}
        />
        <Stat label="声纹" value={speakers.length} sub="已注册" />
      </div>

      <div className="rounded-xl bg-[var(--bg-tertiary)]/60 border border-[color:color-mix(in_srgb,var(--outline-variant)_22%,transparent)] px-3 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">按停顿切段（VAD）</div>
            <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">
              关闭后退回旧的 30 秒硬切；纯静音会直接报「无人声」。
            </div>
          </div>
          <button
            type="button"
            disabled={!draft}
            onClick={() => change('vad_enabled', !vadOn)}
            className={
              'shrink-0 rounded-full px-3 py-1.5 text-xs border transition-colors ' +
              (vadOn
                ? 'border-green-500/50 text-green-400 bg-green-500/10'
                : 'border-[var(--outline-variant)] text-[var(--text-secondary)]')
            }
          >
            {vadOn ? '已开启' : '已关闭'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        {fields.map((f) => (
          <label
            key={f.key}
            className="rounded-xl bg-[var(--bg-tertiary)]/60 px-3 py-2"
          >
            <div className="text-[10.5px] text-[var(--text-secondary)]">
              {f.label}
            </div>
            <div className="flex items-baseline gap-1">
              <input
                type="number"
                min={
                  data && data.bounds && data.bounds[f.key]
                    ? data.bounds[f.key].min
                    : undefined
                }
                max={
                  data && data.bounds && data.bounds[f.key]
                    ? data.bounds[f.key].max
                    : undefined
                }
                step={f.step}
                disabled={!draft || busy}
                value={draft ? (draft[f.key] ?? '') : ''}
                onChange={(e) => change(f.key, e.target.value)}
                className="w-full bg-transparent outline-none text-sm font-medium tabular-nums"
              />
            </div>
            <div className="text-[10px] text-[var(--text-tertiary)]">
              {f.unit}
            </div>
          </label>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!draft || busy || !dirty}
          onClick={() => run('save')}
          className="flex-1 min-w-[140px] rounded-xl bg-[var(--accent)] py-2.5 text-sm font-medium text-white disabled:opacity-40 active:scale-[0.99]"
        >
          {busy === 'save' ? '正在保存…' : dirty ? '保存并应用' : '已保存'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => run('reload')}
          className="rounded-xl border border-[color:color-mix(in_srgb,var(--outline-variant)_50%,transparent)] px-3 py-2.5 text-sm disabled:opacity-40"
        >
          {busy === 'reload' ? '卸载中…' : '重载模型'}
        </button>
        <button
          type="button"
          disabled={!data || !data.defaults || busy}
          onClick={() => {
            setDraft({ ...data.defaults });
            setDirty(true);
            setNote({
              tone: 'muted',
              text: '已填入默认值，点「保存并应用」生效。',
            });
          }}
          className="rounded-xl border border-[color:color-mix(in_srgb,var(--outline-variant)_50%,transparent)] px-3 py-2.5 text-sm disabled:opacity-40"
        >
          恢复默认
        </button>
      </div>

      {note ? (
        <div
          className={
            'rounded-xl border px-3 py-2 text-xs ' +
            (note.tone === 'bad'
              ? 'border-red-500/30 bg-red-500/10 text-red-400'
              : note.tone === 'ok'
                ? 'border-green-500/30 bg-green-500/10 text-green-400'
                : 'border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] text-[var(--text-secondary)]')
          }
        >
          {note.text}
        </div>
      ) : null}

      <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
        <span>
          {health && health.speaker_loaded
            ? '声纹模型已加载'
            : '声纹模型待加载'}
          {' · '}
          <a
            href="#voiceprint"
            className="text-[var(--accent)] hover:underline"
          >
            管理声纹
          </a>
        </span>
        <span>{data && data.settings_file ? data.settings_file : ''}</span>
      </div>
    </Card>
  );
}

function RelayCard() {
  const [relay, setRelay] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [hist, setHist] = useState([]);

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/relay', { cache: 'no-store' });
      const j = await r.json();
      if (j && j.ok) {
        setRelay(j);
        setErr('');
        if (j.metrics) {
          setHist((h) => [
            ...h.slice(-39),
            (j.metrics.rate_in_bps || 0) + (j.metrics.rate_out_bps || 0),
          ]);
        } else {
          setHist([]);
        }
      } else {
        setErr((j && (j.message || j.error)) || '宿主开关服务不可达');
      }
    } catch {
      setErr('宿主开关服务不可达');
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  const toggle = async (next) => {
    setBusy(true);
    setErr('');
    try {
      await fetch('/api/relay?state=' + next, { method: 'POST' });
      for (let i = 0; i < 25; i += 1) {
        await new Promise((r) => setTimeout(r, 1000));
        const r = await fetch('/api/relay', { cache: 'no-store' });
        const j = await r.json();
        if (j && j.ok && j.state === (next === 'on' ? 'on' : 'off')) {
          setRelay(j);
          break;
        }
        if (i === 24) await load();
      }
    } catch {
      setErr('切换请求失败');
    } finally {
      setBusy(false);
    }
  };

  const on = !!(relay && relay.state === 'on');
  const bad = !!(relay && relay.state === 'error');
  const issues = (relay && relay.issues) || [];
  const stateText = !relay
    ? '读取中…'
    : on
      ? '🟢 运行中 — 本机代理与反向隧道都在跑'
      : bad
        ? '🔴 部分异常 — ' +
          (issues.map((i) => RELAY_ISSUES[i] || i).join(' · ') ||
            '进程或端口不齐')
        : '⚪ 已关闭 — 无进程、无监听';
  const conns = (relay && relay.metrics && relay.metrics.conns) || {};
  const metrics = relay && relay.metrics;

  return (
    <Card
      title="校园中继 · 代理监视器"
      hint="本机代理（HTTP / SOCKS5 / SS）+ VPS 反向隧道。关闭会停掉全部进程并清空日志。"
      right={
        busy
          ? '切换中…'
          : on
            ? '✓ 运行中'
            : bad
              ? '✗ 部分异常'
              : relay
                ? '已关闭'
                : '读取中'
      }
    >
      <div
        className={
          'rounded-xl px-3 py-2.5 text-xs ' +
          (on
            ? 'bg-green-500/10 border border-green-500/40'
            : bad
              ? 'bg-red-500/10 border border-red-500/40'
              : 'bg-[var(--bg-tertiary)] border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)]')
        }
      >
        {busy ? '⏳ 切换中…' : stateText}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <button
          onClick={() => toggle('on')}
          disabled={busy || on}
          className="rounded-xl border border-green-500/40 py-2.5 text-sm text-green-400 disabled:opacity-40"
        >
          开启
        </button>
        <button
          onClick={() => toggle('off')}
          disabled={busy || (!on && !bad)}
          className="rounded-xl border border-red-500/40 py-2.5 text-sm text-red-400 disabled:opacity-40"
        >
          关闭
        </button>
      </div>

      {relay ? (
        <>
          <div className="grid grid-cols-3 gap-2">
            <RelayStat
              label="连接"
              value={conns.total || 0}
              sub={`HTTP ${conns[18443] || 0} · SOCKS5 ${conns[11081] || 0} · SS ${conns[18388] || 0}`}
            />
            <RelayStat
              label="速率"
              value={
                metrics
                  ? fmtBytes(
                      (metrics.rate_in_bps || 0) + (metrics.rate_out_bps || 0),
                    ) + '/s'
                  : '—'
              }
              sub={
                metrics
                  ? `读 ${fmtBytes(metrics.rate_in_bps)} · 写 ${fmtBytes(metrics.rate_out_bps)}`
                  : '无数据'
              }
            />
            <RelayStat
              label="sync-agent 运行"
              value={metrics ? fmtDur(metrics.uptime_s) : '—'}
              sub={
                metrics
                  ? `${metrics.rss_mb || 0} MB · CPU ${metrics.cpu_pct || 0}%`
                  : '无数据'
              }
            />
          </div>

          {hist.length > 1 ? (
            <svg
              viewBox="0 0 300 36"
              className="w-full h-9"
              preserveAspectRatio="none"
            >
              <polyline
                fill="none"
                stroke="rgb(34,197,94)"
                strokeWidth="1.6"
                points={hist
                  .map((v, i) => {
                    const peak = Math.max(...hist, 1);
                    const x = (i / (hist.length - 1)) * 300;
                    const y = 34 - Math.min(32, (v / peak) * 32);
                    return `${x.toFixed(1)},${y.toFixed(1)}`;
                  })
                  .join(' ')}
              />
            </svg>
          ) : null}

          <div className="text-[11px] text-[var(--text-secondary)] leading-relaxed space-y-0.5">
            <div>
              进程：sync-agent{' '}
              {relay.procs && relay.procs['sync-agent'] ? '✓' : '✗'} · 反向隧道{' '}
              {relay.procs && relay.procs.revtun ? '✓' : '✗'} · frp 备用{' '}
              {relay.procs && relay.procs['tunnel-agent'] ? '✓' : '—'}
            </div>
            <div>
              端口：{relay.listening || 0}/
              {relay.ports ? relay.ports.length : 3} · VPS relayd:{' '}
              {relay.vps || '—'}
              {relay.vps_checked_at
                ? `（${fmtClock(relay.vps_checked_at)} 查询）`
                : ''}
            </div>
            <div>
              累计：读取 {metrics ? fmtBytes(metrics.bytes_in) : '—'} · 写入{' '}
              {metrics ? fmtBytes(metrics.bytes_out) : '—'} · 更新于{' '}
              {fmtClock(relay.checked_at)}
            </div>
          </div>
        </>
      ) : (
        <div className="text-[11px] text-[var(--text-secondary)]">
          正在读取宿主状态…
        </div>
      )}
      {err ? <div className="text-[11px] text-red-400">{err}</div> : null}
    </Card>
  );
}

// ============================================================================
// 主页面
// ============================================================================

export default function ControlPage() {
  const [bundle, setBundle] = useState(null);
  const [reg, setReg] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reindexBusy, setReindexBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  const refreshStatus = useCallback(async () => {
    try {
      const r = await fetch('/api/models/status', { cache: 'no-store' });
      const j = await r.json();
      if (j) setStatus(j);
    } catch {
      /* status is best-effort */
    }
  }, []);

  const loadAll = useCallback(async () => {
    setError('');
    try {
      const [modelsRes, catalogRes] = await Promise.all([
        fetch('/api/control/models', { cache: 'no-store' }),
        fetch('/api/models/catalog', { cache: 'no-store' }),
      ]);
      const models = await modelsRes.json();
      const cat = await catalogRes.json();
      if (models.error) throw new Error(models.error);
      setBundle(models);
      setReg(models.registry);
      setCatalog(cat);
      await refreshStatus();
    } catch (e) {
      setError(String((e && e.message) || e));
    }
  }, [refreshStatus]);

  useEffect(() => {
    loadAll();
    const t = setInterval(refreshStatus, 30000);
    return () => clearInterval(t);
  }, [loadAll, refreshStatus]);

  const vars = (reg && reg.variables) || {};
  const magpieVarId = useMemo(() => {
    if (vars[MAGPIE_WORKDASH]) return MAGPIE_WORKDASH;
    const found = Object.entries(vars).find(
      ([, v]) =>
        /magpie/i.test(String((v && v.label) || '')) &&
        !/gbrain|hermes|opencode/i.test(String((v && v.label) || '')),
    );
    return found ? found[0] : '';
  }, [vars]);
  const gbrainVarId = useMemo(() => {
    if (vars[MAGPIE_GBRAIN]) return MAGPIE_GBRAIN;
    const found = Object.entries(vars).find(
      ([, v]) =>
        /magpie/i.test(String((v && v.label) || '')) &&
        !/hermes|opencode/i.test(String((v && v.label) || '')),
    );
    return found ? found[0] : magpieVarId;
  }, [vars, magpieVarId]);
  const hermesVarId = useMemo(() => {
    if (vars[MAGPIE_HERMES]) return MAGPIE_HERMES;
    const found = Object.entries(vars).find(
      ([, v]) =>
        /magpie/i.test(String((v && v.label) || '')) &&
        /hermes/i.test(String((v && v.label) || '')),
    );
    return found ? found[0] : '';
  }, [vars]);

  const workdash = (reg && reg.workdash) || {};
  const gbrain = (reg && reg.gbrain) || {};
  const english = (reg && reg.english) || {};
  const hermes = (reg && reg.hermes) || {};

  const updateRole = useCallback(
    (section, id, model) => {
      const nextModel = String(model || '').trim();
      setReg((r) => {
        if (!r) return r;
        if (section === 'gbrain') {
          const varId = nextModel ? gbrainVarId : '';
          return {
            ...r,
            gbrain: {
              ...(r.gbrain || {}),
              [id]: {
                ...((r.gbrain || {})[id] || {}),
                var: varId,
                model: nextModel,
              },
            },
          };
        }
        if (section === 'hermes') {
          const varId = nextModel ? hermesVarId : '';
          return {
            ...r,
            hermes: {
              ...(r.hermes || {}),
              [id]: {
                ...((r.hermes || {})[id] || {}),
                var: varId,
                model: nextModel,
              },
            },
          };
        }
        if (section === 'english') {
          const varId = nextModel ? magpieVarId : '';
          return {
            ...r,
            english: {
              ...(r.english || {}),
              [id]: {
                ...((r.english || {})[id] || {}),
                var: varId,
                model: nextModel,
              },
            },
          };
        }
        const varId = nextModel ? magpieVarId : '';
        return {
          ...r,
          workdash: {
            ...(r.workdash || {}),
            [id]: {
              ...((r.workdash || {})[id] || {}),
              var: varId,
              model: nextModel,
            },
          },
        };
      });
    },
    [gbrainVarId, magpieVarId, hermesVarId],
  );

  const refModel = (section, id) => {
    const ref =
      section === 'gbrain'
        ? (gbrain || {})[id] || {}
        : section === 'english'
          ? (english || {})[id] || {}
          : section === 'hermes'
            ? (hermes || {})[id] || {}
            : (workdash || {})[id] || {};
    const v = vars[ref.var];
    return String(ref.model || (v && v.model) || '').trim();
  };

  const roleHint = (section, id) => {
    const ref =
      section === 'gbrain'
        ? (gbrain || {})[id] || {}
        : section === 'english'
          ? (english || {})[id] || {}
          : section === 'hermes'
            ? (hermes || {})[id] || {}
            : (workdash || {})[id] || {};
    const varId = String(ref.var || '');
    if (!varId) return '';
    const preferred =
      section === 'gbrain'
        ? gbrainVarId
        : section === 'hermes'
          ? hermesVarId
          : magpieVarId;
    if (varId === preferred) return '';
    return `当前引用旧变量 ${varId}；保存前选择模型会切到 Magpie`;
  };

  const workdashSlots = (bundle && bundle.workdashSlots) || [];
  const workdashGroups = (bundle && bundle.workdashGroups) || [];
  const englishSlots = (bundle && bundle.englishSlots) || [];
  const englishRuntime = (bundle && bundle.englishRuntime) || {};
  const hermesRoles = (bundle && bundle.hermesRoles) || [];
  const gatewayAudioModels = useMemo(() => {
    const all = (catalog && catalog.direct) || [];
    return {
      tts: all.filter((m) => m.kind === 'tts'),
      asr: all.filter((m) => m.kind === 'asr'),
    };
  }, [catalog]);

  // Meeting ASR choices: local sidecar (default), local SenseVoice through
  // Magpie, and the StepFun cloud ASR variables. Text/Magpie chat models are
  // deliberately excluded so ASR can't inherit the meeting-summary model.
  const asrChoices = useMemo(() => {
    const list = [{ value: '', label: '本机 SenseVoice（直连，免费）' }];
    if (magpieVarId) {
      list.push({
        value: `${magpieVarId}|local-asr/sensevoice-small`,
        label: 'Magpie 本地 SenseVoice（经网关）',
      });
    }
    for (const [id, v] of Object.entries(vars)) {
      if (!v || id === magpieVarId) continue;
      if (!/stepfun/i.test(String(v.base_url || ''))) continue;
      const models = Array.isArray(v.models) ? v.models : [];
      const model =
        models.find((m) => /asr/i.test(m) && !/tts|chat|realtime/i.test(m)) ||
        (/asr/i.test(String(v.model || '')) ? v.model : '');
      if (!model) continue;
      list.push({
        value: `${id}|${model}`,
        label: `${v.label || id} · ${model}`,
      });
    }
    return list;
  }, [vars, magpieVarId]);

  const asrValue = useMemo(() => {
    const ref = (workdash && workdash.asr) || {};
    const id = String(ref.var || '');
    const model = String(ref.model || '');
    if (!id && !model) return '';
    return id ? `${id}|${model}` : '';
  }, [workdash]);

  const updateWorkdashAudio = useCallback((choice) => {
    const [varId = '', model = ''] = String(choice || '').split('|');
    setReg((r) => {
      if (!r) return r;
      return {
        ...r,
        workdash: {
          ...(r.workdash || {}),
          asr: { var: varId, model },
        },
      };
    });
  }, []);

  const updateEnglishNative = useCallback(
    (id, model) => {
      setReg((r) => {
        if (!r) return r;
        return {
          ...r,
          english: {
            ...(r.english || {}),
            [id]: {
              ...((r.english || {})[id] || {}),
              var: model ? magpieVarId : '',
              model,
              base_url: '',
              api_key: '',
            },
          },
        };
      });
    },
    [magpieVarId],
  );
  const gbrainSlots = (bundle && bundle.slots) || [];
  const gbrainCats = (bundle && bundle.categories) || [];

  const wdGroups = useMemo(() => {
    const known = workdashGroups.filter((g) => g.id !== 'opencode');
    const groups = known
      .map((g) => ({
        ...g,
        items: workdashSlots.filter(
          (s) =>
            (s.group || 'meeting') === g.id &&
            isLlmSlot(s) &&
            !NATIVE_IDS.has(s.id),
        ),
      }))
      .filter((g) => g.items.length);
    const covered = new Set(groups.flatMap((g) => g.items.map((s) => s.id)));
    const rest = workdashSlots.filter(
      (s) =>
        !covered.has(s.id) &&
        isLlmSlot(s) &&
        !NATIVE_IDS.has(s.id) &&
        s.group !== 'opencode',
    );
    if (rest.length)
      groups.push({ id: '_other', label: '其它角色', hint: '', items: rest });
    return groups;
  }, [workdashGroups, workdashSlots]);

  const gbrainGroups = useMemo(() => {
    const groups = gbrainCats
      .map((c) => ({ ...c, items: gbrainSlots.filter((s) => s.cat === c.id) }))
      .filter((g) => g.items.length);
    const known = new Set(gbrainCats.map((c) => c.id));
    const rest = gbrainSlots.filter((s) => !s.cat || !known.has(s.cat));
    if (rest.length)
      groups.push({ id: '_rest', label: '其它', hint: '', items: rest });
    return groups;
  }, [gbrainCats, gbrainSlots]);

  const allLlmRoles = useMemo(() => {
    const list = [];
    for (const s of workdashSlots) {
      if (isLlmSlot(s) && !NATIVE_IDS.has(s.id) && s.group !== 'opencode') {
        list.push({
          section: 'workdash',
          id: s.id,
          model: refModel('workdash', s.id),
        });
      }
    }
    for (const s of gbrainSlots)
      list.push({
        section: 'gbrain',
        id: s.id,
        model: refModel('gbrain', s.id),
      });
    list.push({
      section: 'gbrain',
      id: 'embedding',
      model: refModel('gbrain', 'embedding'),
    });
    for (const s of englishSlots) {
      if (s.kind === 'llm')
        list.push({
          section: 'english',
          id: s.id,
          model: refModel('english', s.id),
        });
    }
    for (const s of hermesRoles) {
      if (s.kind === 'chat')
        list.push({
          section: 'hermes',
          id: s.id,
          model: refModel('hermes', s.id),
        });
    }
    return list;
  }, [
    workdashSlots,
    gbrainSlots,
    englishSlots,
    hermesRoles,
    workdash,
    gbrain,
    english,
    hermes,
    vars,
  ]);

  const roleStats = useMemo(() => {
    let configured = 0;
    let follow = 0;
    let bad = 0;
    for (const r of allLlmRoles) {
      const kind =
        r.id === 'embedding'
          ? 'embedding'
          : r.id === 'reranker'
            ? 'rerank'
            : 'chat';
      const h = healthOf(r.model, catalog, kind);
      if (!r.model) follow += 1;
      else {
        configured += 1;
        if (h.tone === 'bad') bad += 1;
      }
    }
    return { total: allLlmRoles.length, configured, follow, bad };
  }, [allLlmRoles, catalog]);

  const visibleVars = useMemo(() => Object.entries(vars), [vars]);

  const legacyIds = useMemo(
    () =>
      visibleVars
        .map(([id]) => id)
        .filter(
          (id) => id !== magpieVarId && id !== gbrainVarId && id !== hermesVarId,
        ),
    [visibleVars, magpieVarId, gbrainVarId, hermesVarId],
  );

  const legacyRefCount = useMemo(() => {
    let n = 0;
    const count = (section, ids) => {
      const source =
        section === 'gbrain'
          ? gbrain
          : section === 'english'
            ? english
            : section === 'hermes'
              ? hermes
              : workdash;
      for (const id of ids) {
        const varId = ((source || {})[id] || {}).var || '';
        if (varId && legacyIds.includes(varId)) n += 1;
      }
    };
    count(
      'workdash',
      workdashSlots.filter((s) => isLlmSlot(s)).map((s) => s.id),
    );
    count('gbrain', [...gbrainSlots.map((s) => s.id), 'embedding']);
    count(
      'english',
      englishSlots.filter((s) => s.kind === 'llm').map((s) => s.id),
    );
    count(
      'hermes',
      hermesRoles.map((s) => s.id),
    );
    return n;
  }, [
    workdashSlots,
    gbrainSlots,
    englishSlots,
    hermesRoles,
    workdash,
    gbrain,
    english,
    hermes,
    legacyIds,
  ]);

  const save = async () => {
    if (!reg) return;
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch('/api/control/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ registry: reg }),
      });
      const j = await res.json();
      setResult(j);
      if (j && j.ok) await refreshStatus();
    } catch (e) {
      setResult({ ok: false, error: String((e && e.message) || e) });
    } finally {
      setBusy(false);
    }
  };

  const reindex = async () => {
    if (!reg) return;
    setReindexBusy(true);
    setResult(null);
    try {
      const res = await fetch('/api/control/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ registry: reg, reindex: true, max_cost_usd: 1 }),
      });
      const j = await res.json();
      setResult(j);
      if (j && !j.error) await refreshStatus();
    } catch (e) {
      setResult({ ok: false, error: String((e && e.message) || e) });
    } finally {
      setReindexBusy(false);
    }
  };

  const migrateLegacy = () => {
    if (!magpieVarId) return;
    if (
      !window.confirm(
        '把仍指向旧变量的角色切换到 Magpie？目录里已有的模型会保留，否则改用默认模型。\n\n注意：English 的对话 / 大纲会从 StepAudio 切到文本模型；GBrain 嵌入模型改动后需要重建向量索引。',
      )
    )
      return;
    setReg((r) => {
      if (!r) return r;
      const directModels = (catalog && catalog.direct) || [];
      const known = new Set([
        ...((catalog && catalog.aliases) || []).map((a) => a.id),
        ...directModels.map((m) => m.id),
      ]);
      const firstOf = (predicate, fallback) => {
        const found = directModels.find(predicate);
        return found ? found.id : fallback;
      };
      const pick = (model, roleId = '') => {
        const m = String(model || '').trim();
        if (m && known.has(m)) return m;
        if (roleId === 'embedding') {
          return firstOf(
            (x) => x.kind === 'embedding',
            'example-org/qwen3.7-text-embedding',
          );
        }
        if (roleId === 'reranker') {
          return firstOf(
            (x) => x.kind === 'rerank',
            'example-org/qwen3.7-text-rerank',
          );
        }
        if (roleId === 'vision' || roleId === 'ocr' || roleId === 'vlm') {
          return firstOf(
            (x) =>
              (x.modalities?.input || []).includes('image') &&
              x.kind !== 'embedding' &&
              x.kind !== 'rerank',
            DEFAULT_MODEL,
          );
        }
        return DEFAULT_MODEL;
      };
      const workdashNext = { ...(r.workdash || {}) };
      for (const s of workdashSlots) {
        if (!isLlmSlot(s) || NATIVE_IDS.has(s.id) || s.group === 'opencode')
          continue;
        const ref = workdashNext[s.id] || {};
        if (ref.var && !legacyIds.includes(ref.var)) continue;
        if (!ref.var) continue;
        workdashNext[s.id] = { var: magpieVarId, model: pick(ref.model, s.id) };
      }
      const gbrainNext = { ...(r.gbrain || {}) };
      for (const s of [...gbrainSlots.map((x) => x.id), 'embedding']) {
        const ref = gbrainNext[s] || {};
        if (ref.var && !legacyIds.includes(ref.var)) continue;
        if (!ref.var) continue;
        gbrainNext[s] = { var: gbrainVarId, model: pick(ref.model, s) };
      }
      const englishNext = { ...(r.english || {}) };
      for (const s of englishSlots) {
        if (s.kind !== 'llm') continue;
        const ref = englishNext[s.id] || {};
        if (ref.var && !legacyIds.includes(ref.var)) continue;
        if (!ref.var) continue;
        englishNext[s.id] = {
          ...ref,
          var: magpieVarId,
          model: pick(ref.model, s.id),
        };
      }
      const hermesNext = { ...(r.hermes || {}) };
      for (const s of hermesRoles) {
        const ref = hermesNext[s.id] || {};
        if (!ref.var || !legacyIds.includes(ref.var)) continue;
        const model =
          s.kind === 'asr'
            ? firstOf((x) => x.kind === 'asr', 'local-asr/sensevoice-small')
            : s.kind === 'tts'
              ? firstOf((x) => x.kind === 'tts', 'local-tts/piper-en_US-lessac-medium')
              : pick(ref.model, s.id);
        hermesNext[s.id] = { ...ref, var: hermesVarId, model };
      }
      return {
        ...r,
        workdash: workdashNext,
        gbrain: gbrainNext,
        english: englishNext,
        hermes: hermesNext,
      };
    });
  };

  if (!reg || !bundle) {
    return (
      <div className="min-h-full bg-[var(--bg-primary)]">
        <div className="mx-auto max-w-4xl px-3 py-6 pb-28">
          <h1 className="text-xl font-bold text-center mb-4">模型管理</h1>
          {error ? (
            <div className="rounded-xl bg-red-500/10 border border-red-500/30 p-3 text-sm text-red-400">
              {error}
            </div>
          ) : (
            <div className="text-sm text-[var(--text-secondary)]">
              正在加载模型数据…
            </div>
          )}
        </div>
      </div>
    );
  }

  const gateway = (status && status.gateway) || {};
  const usage = status && status.usage;
  const sync = (status && status.gbrain) || {};
  const reindexState = status && status.reindex;

  const roleTone = roleStats.bad
    ? 'text-red-400'
    : roleStats.follow
      ? 'text-yellow-400'
      : 'text-green-400';
  const gatewayTone = gateway.online ? 'text-green-400' : 'text-red-400';
  const usageTone = usage && usage.errors ? 'text-yellow-400' : '';

  return (
    <div className="min-h-full bg-[var(--bg-primary)]">
      <div className="mx-auto max-w-4xl px-3 py-6 pb-28 space-y-5">
        <div className="flex items-center gap-2">
          <div className="flex-1">
            <h1 className="text-xl font-bold">模型管理</h1>
            <div className="text-xs text-[var(--text-secondary)] mt-0.5">
              WorkDash · Hermes · GBrain · 英语中心 · 本地通道。网关自身的供应商 /
              密钥 / 路由组请去 Magpie 管理页。
            </div>
          </div>
          <button
            onClick={loadAll}
            className="px-3 py-1.5 text-xs rounded-lg border hover:bg-[var(--surface-container-high)]"
          >
            ⟳ 刷新
          </button>
        </div>

        {/* 状态总览 */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
          <Stat
            label="Magpie 网关"
            value={gateway.online ? '在线' : '离线'}
            sub={
              gateway.online
                ? `${gateway.version || '—'} · ${gateway.models || 0} 模型 · ${gateway.aliases || 0} 别名`
                : gateway.errors?.[0] || '无法连接'
            }
            tone={gatewayTone}
          />
          <Stat
            label="今日调用"
            value={usage ? fmtInt(usage.calls) : '—'}
            sub={
              usage
                ? `错误 ${fmtInt(usage.errors)} · 重试 ${fmtInt(usage.retried)}`
                : status?.usage_error || '读取中'
            }
            tone={usageTone}
          />
          <Stat
            label="今日花费"
            value={usage ? fmtMoney(usage.cost, status?.fx) : '—'}
            sub={
              usage
                ? `缓存 ${fmtInt(usage.cache_read)} tokens${status?.fx?.rate ? ` · ¥${Number(status.fx.rate).toFixed(2)}/$` : ''}`
                : '读取中'
            }
          />
          <Stat
            label="角色健康"
            value={`${roleStats.configured}/${roleStats.total}`}
            sub={`跟随默认 ${roleStats.follow} · 异常 ${roleStats.bad}`}
            tone={roleTone}
          />
          <Stat
            label="GBrain 同步"
            value={
              sync.applied_at ? (sync.fresh ? '已生效' : '待生效') : '未同步'
            }
            sub={
              reindexState?.state
                ? `重建索引：${reindexState.state}`
                : sync.errors?.length
                  ? `错误 ${sync.errors.length}`
                  : `${sync.keys || 0} 个键`
            }
            tone={
              sync.errors?.length
                ? 'text-red-400'
                : sync.fresh
                  ? 'text-green-400'
                  : 'text-yellow-400'
            }
          />
        </div>

        {gateway.errors?.length ? (
          <div className="rounded-xl bg-red-500/10 border border-red-500/30 p-3 text-xs text-red-400">
            网关：{gateway.errors.join(' · ')}
          </div>
        ) : null}

        {/* WorkDash 角色 */}
        <Card
          title="WorkDash 角色"
          hint="会议、首页、语音、FT 实验室等应用侧调用。选一个模型即切换到 Magpie；留空则沿用旧配置兜底。"
          right={`${allLlmRoles.filter((r) => r.section === 'workdash').length} 个角色`}
        >
          {!magpieVarId ? (
            <div className="text-sm text-red-400">
              没有找到 Magpie 变量（magpie-workdash），请先在旧配置里补一个。
            </div>
          ) : null}
          {wdGroups.map((group) => (
            <div key={group.id} className="space-y-2">
              <div className="text-xs font-medium text-[var(--text-secondary)] mt-2">
                {group.label}
                {group.hint ? (
                  <span className="font-normal"> · {group.hint}</span>
                ) : null}
              </div>
              {group.items.map((slot) => (
                <RoleRow
                  key={slot.id}
                  label={slot.label}
                  desc={slot.desc}
                  model={refModel('workdash', slot.id)}
                  onChange={(m) => updateRole('workdash', slot.id, m)}
                  catalog={catalog}
                  kind="chat"
                  disabled={!magpieVarId}
                  hint={roleHint('workdash', slot.id)}
                />
              ))}
            </div>
          ))}
        </Card>

        {/* Hermes 角色 */}
        <Card
          title="Hermes 角色"
          hint="Hermes 主模型、辅助任务与语音全部走 Magpie；选择模型即切换，地址和密钥统一继承 Magpie 变量。保存后宿主同步器约 1 分钟内写入 ~/.hermes。"
          right={`${hermesRoles.length} 个角色`}
        >
          {!hermesVarId ? (
            <div className="text-sm text-red-400">
              没有找到 Hermes 的 Magpie 变量（magpie-hermes），请先补一个。
            </div>
          ) : null}
          {hermesRoles
            .filter((slot) => slot.kind === 'chat')
            .map((slot) => (
              <RoleRow
                key={slot.id}
                label={slot.label}
                desc={slot.desc}
                model={refModel('hermes', slot.id)}
                onChange={(m) => updateRole('hermes', slot.id, m)}
                catalog={catalog}
                kind="chat"
                disabled={!hermesVarId}
                hint={
                  slot.id === 'aux' && !refModel('hermes', slot.id)
                    ? '留空 = 全部辅助任务跟随主模型'
                    : roleHint('hermes', slot.id)
                }
              />
            ))}
          {hermesRoles
            .filter((slot) => slot.kind === 'asr' || slot.kind === 'tts')
            .map((slot) => {
              const current = refModel('hermes', slot.id);
              const models = gatewayAudioModels[slot.kind] || [];
              const options = [
                { value: '', label: '未指定（沿用 Hermes 当前配置）' },
                ...models.map((m) => ({
                  value: m.id,
                  label: `${m.id}${m.name && m.name !== m.id ? ' · ' + m.name : ''}`,
                })),
                ...(current && !models.some((m) => m.id === current)
                  ? [{ value: current, label: `旧配置：${current}` }]
                  : []),
              ];
              return (
                <ChoiceRow
                  key={slot.id}
                  label={slot.label}
                  desc={slot.desc}
                  value={current}
                  options={options}
                  onChange={(value) => updateRole('hermes', slot.id, value)}
                  hint={
                    current
                      ? `当前：${current} · 网关 ${hostOf((vars[hermesVarId] || {}).base_url) || '—'}`
                      : '选择 Magpie 音频模型；地址统一使用 Magpie 网关'
                  }
                />
              );
            })}
        </Card>

        {/* GBrain 角色 */}
        <Card
          title="GBrain 角色"
          hint="GBrain 的对话、推理、后台任务与检索。保存后宿主同步器约 1 分钟内写入 GBrain。"
          right={`${gbrainSlots.length + 1} 个角色`}
        >
          {gbrainGroups.map((group) => (
            <details
              key={group.id}
              open={group.id === 'core'}
              className="rounded-xl border border-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)] overflow-hidden"
            >
              <summary className="cursor-pointer px-3 py-2 text-xs font-medium bg-[var(--bg-tertiary)]">
                {group.label}
                <span className="font-normal text-[var(--text-secondary)]">
                  {' '}
                  · {group.items.length} 个
                </span>
                {group.hint ? (
                  <span className="font-normal text-[var(--text-secondary)]">
                    {' '}
                    · {group.hint}
                  </span>
                ) : null}
              </summary>
              <div className="p-2 grid gap-2">
                {group.items.map((slot) => {
                  const kind =
                    slot.id === 'reranker'
                      ? 'rerank'
                      : slot.id === 'vision' || slot.id === 'ocr'
                        ? 'vision'
                        : 'chat';
                  return (
                    <RoleRow
                      key={slot.id}
                      label={slot.label}
                      desc={slot.desc}
                      model={refModel('gbrain', slot.id)}
                      onChange={(m) => updateRole('gbrain', slot.id, m)}
                      catalog={catalog}
                      kind={kind}
                      disabled={!gbrainVarId}
                      hint={roleHint('gbrain', slot.id)}
                    />
                  );
                })}
              </div>
            </details>
          ))}

          <div className="rounded-xl bg-[var(--bg-tertiary)]/60 border border-[color:color-mix(in_srgb,var(--outline-variant)_22%,transparent)] px-3 py-2.5">
            <div className="flex items-center gap-2">
              <Dot
                tone={
                  healthOf(
                    refModel('gbrain', 'embedding'),
                    catalog,
                    'embedding',
                  ).tone
                }
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">嵌入模型</div>
                <div className="text-[11px] text-[var(--text-secondary)] mt-0.5">
                  语义检索用；改动需要重建向量索引。embedding 请选
                  provider/model，不要用 auto/*。
                </div>
              </div>
            </div>
            <div className="mt-2">
              <ModelSelect
                value={refModel('gbrain', 'embedding')}
                onChange={(m) => updateRole('gbrain', 'embedding', m)}
                catalog={catalog}
                kind="embedding"
                disabled={!gbrainVarId}
              />
              {roleHint('gbrain', 'embedding') ? (
                <div className="text-[10.5px] text-[var(--text-secondary)] mt-1">
                  {roleHint('gbrain', 'embedding')}
                </div>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2 mt-2">
              <div className="text-[10.5px] text-[var(--text-secondary)]">
                {reindexState?.state
                  ? `重建索引：${reindexState.state} · ${reindexState.target || ''}`
                  : '当前没有重建任务'}
              </div>
              <button
                onClick={reindex}
                disabled={reindexBusy || !refModel('gbrain', 'embedding')}
                className="shrink-0 rounded-lg border px-2.5 py-1 text-[11px] hover:bg-[var(--surface-container-high)] disabled:opacity-40"
              >
                {reindexBusy ? '提交中…' : '重建向量索引'}
              </button>
            </div>
          </div>
        </Card>

        {/* 英语学习中心 */}
        <Card
          title="英语学习中心"
          hint="作业识别、学习项提炼、对话、批改、大纲与总结。TTS/ASR 在下方通道卡片里切换本地/云端。"
          right={`${englishSlots.filter((s) => s.kind === 'llm').length} 个角色`}
        >
          {englishSlots
            .filter((s) => s.kind === 'llm')
            .map((slot) => (
              <RoleRow
                key={slot.id}
                label={slot.label}
                desc={slot.desc}
                model={refModel('english', slot.id)}
                onChange={(m) => updateRole('english', slot.id, m)}
                catalog={catalog}
                kind="chat"
                disabled={!magpieVarId}
                hint={roleHint('english', slot.id)}
              />
            ))}
        </Card>

        {/* 本地 / 原生通道 */}
        <Card
          title="通道与本地模型"
          hint="英语 TTS/ASR 统一走 Magpie：地址固定为网关，这里只切换模型；录音转写仍可单独选本机或网关。"
        >
          {workdashSlots
            .filter((s) => NATIVE_IDS.has(s.id))
            .map((slot) => {
              if (slot.id === 'asr') {
                return (
                  <ChoiceRow
                    key={slot.id}
                    label={slot.label}
                    desc={slot.desc}
                    value={asrValue}
                    options={asrChoices}
                    onChange={updateWorkdashAudio}
                    hint={
                      asrValue
                        ? '当前已指定 ASR 线路；保存并应用后生效'
                        : '默认使用本机 SenseVoice，不需要云端密钥'
                    }
                  />
                );
              }
              const ref = workdash[slot.id] || {};
              const v = vars[ref.var];
              const value = String(ref.model || (v && v.model) || '').trim();
              return (
                <NativeRow
                  key={slot.id}
                  label={slot.label}
                  desc={slot.desc}
                  value={value || (v ? v.label : '')}
                  hint={
                    v
                      ? `变量：${v.label || ref.var} · ${hostOf(v.base_url) || '由通道决定'}`
                      : '留空 = 本机/环境默认'
                  }
                />
              );
            })}
          {englishSlots
            .filter((s) => s.kind !== 'llm')
            .map((slot) => {
              const current =
                String((english[slot.id] || {}).model || '').trim() ||
                String(englishRuntime[slot.id] || '').trim();
              const models = gatewayAudioModels[slot.id] || [];
              const options = [
                { value: '', label: '未指定（沿用边车当前配置）' },
                ...models.map((m) => ({
                  value: m.id,
                  label: `${m.id}${m.name && m.name !== m.id ? ' · ' + m.name : ''}`,
                })),
                ...(current && !models.some((m) => m.id === current)
                  ? [{ value: current, label: `旧配置：${current}` }]
                  : []),
              ];
              const magpieHost = hostOf((vars[magpieVarId] || {}).base_url);
              return (
                <ChoiceRow
                  key={slot.id}
                  label={slot.label}
                  desc={slot.desc}
                  value={current}
                  options={options}
                  onChange={(value) => updateEnglishNative(slot.id, value)}
                  hint={
                    current
                      ? `当前：${current}${magpieHost ? ` · 网关 ${magpieHost}` : ''}`
                      : '选择 Magpie 模型；地址统一使用 Magpie 网关'
                  }
                />
              );
            })}
        </Card>

        {/* 旧配置 */}
        <Card
          title="旧配置（只读兜底）"
          hint="旧的变量池 / 兼容变量只作为未配置角色时的兜底，不再在这里编辑。"
          right={`${legacyIds.length} 个旧变量 · ${legacyRefCount} 个角色仍引用`}
        >
          <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--bg-tertiary)] px-3 py-2.5">
            <div className="text-xs text-[var(--text-secondary)]">
              {legacyRefCount > 0
                ? `仍有 ${legacyRefCount} 个角色指向旧变量。选 Magpie 模型后会逐个切换。`
                : '所有文本角色都已指向 Magpie（或留空跟随兜底）。'}
            </div>
            <button
              onClick={migrateLegacy}
              disabled={!magpieVarId || legacyRefCount === 0}
              className="shrink-0 rounded-lg border px-2.5 py-1 text-[11px] hover:bg-[var(--surface-container-high)] disabled:opacity-40"
            >
              迁移到 Magpie
            </button>
          </div>

          <details className="rounded-xl border border-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)] overflow-hidden">
            <summary className="cursor-pointer px-3 py-2 text-xs font-medium bg-[var(--bg-tertiary)]">
              查看旧变量（{visibleVars.length} 个）
            </summary>
            <div className="divide-y divide-[color:color-mix(in_srgb,var(--outline-variant)_20%,transparent)]">
              {visibleVars.map(([id, v]) => (
                <div key={id} className="px-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{v.label || id}</span>
                    <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                      {id}
                    </span>
                    {id === magpieVarId || id === gbrainVarId ? (
                      <span className="rounded bg-green-500/10 px-1.5 py-0.5 text-[10px] text-green-400">
                        Magpie
                      </span>
                    ) : (
                      <span className="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        旧
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[10.5px] text-[var(--text-secondary)] break-all">
                    {hostOf(v.base_url) || '无地址'} / {v.model || '无默认模型'}{' '}
                    · key {v.api_key ? '已设置' : '未设置'}
                  </div>
                </div>
              ))}
            </div>
          </details>
        </Card>

        {/* 保存 */}
        <div className="pt-1">
          <button
            disabled={busy}
            onClick={save}
            className="w-full rounded-xl bg-[var(--accent)] py-3 font-medium text-white disabled:opacity-50 active:scale-[0.99]"
          >
            {busy ? '正在应用…' : '保存并应用'}
          </button>
          {result ? (
            <div
              className={
                'mt-3 rounded-xl border p-3 text-xs ' +
                (result.ok === false
                  ? 'border-red-500/30 bg-red-500/10 text-red-400'
                  : 'border-green-500/30 bg-green-500/10 text-green-400')
              }
            >
              {result.error
                ? result.error
                : result.ok
                  ? ['已保存。', ...(result.extra || [])].join(' ')
                  : '操作完成'}
            </div>
          ) : null}
        </div>

        <LocalAsrCard />

        <div id="voiceprint" className="scroll-mt-24">
          <Card
            title="声纹管理"
            hint="声纹关联人物库；支持 1:1 验证、1:N 识别和会议自动提取。CAM++ 提取说话人向量，音频只在录音时经过浏览器，向量存宿主机，不上传云端。"
          >
            <VoiceprintClient embedded />
          </Card>
        </div>

        <RelayCard />
      </div>
    </div>
  );
}
