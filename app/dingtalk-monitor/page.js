'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  AtSign,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Info,
  Plus,
  RefreshCw,
  Repeat2,
  Save,
  Send,
  Thermometer,
  Trash2,
  UserX,
  XCircle,
} from 'lucide-react';
import PromiseLedger from '@/components/dingtalk/PromiseLedger';
import { isImeComposing } from '@/lib/ime';

const POLL_MS = 8000;

// localStorage 快照键（本地优先渲染用）。settings 只含群策略与 MCP 地址/
// 环境变量名，无密钥明文；结构校验见挂载 effect。
const SETTINGS_CACHE_KEY = 'wd.dingtalk-monitor.settings.v1';

const CARD =
  'rounded-2xl border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] bg-[var(--bg-secondary)]';
const INPUT =
  'w-full rounded-xl border border-[color:color-mix(in_srgb,var(--outline-variant)_40%,transparent)] bg-[var(--bg-tertiary)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]';
const LABEL = 'text-xs font-semibold text-[var(--text-secondary)]';

// ─────────────────────────── 小控件 ───────────────────────────

function Toggle({ on, onChange, disabled }) {
  return (
    <button
      type="button"
      onClick={() => !disabled && onChange(!on)}
      disabled={disabled}
      aria-pressed={on}
      className={`relative h-[26px] w-[44px] shrink-0 rounded-full transition-colors ${
        on ? 'bg-green-500' : 'bg-[color:color-mix(in_srgb,var(--outline-variant)_60%,transparent)]'
      } ${disabled ? 'opacity-40' : ''}`}
    >
      <span
        className={`absolute top-[3px] h-[20px] w-[20px] rounded-full bg-white shadow transition-all ${
          on ? 'left-[21px]' : 'left-[3px]'
        }`}
      />
    </button>
  );
}

function Field({ label, hint, children }) {
  return (
    <label className="block space-y-1">
      <span className={LABEL}>{label}</span>
      {children}
      {hint ? <span className="block text-[11px] text-[var(--text-secondary)]">{hint}</span> : null}
    </label>
  );
}

function Tag({ children, tone = 'muted' }) {
  const map = {
    green: 'bg-green-500/15 text-green-400',
    red: 'bg-red-500/15 text-red-400',
    accent: 'bg-[color:color-mix(in_srgb,var(--accent)_15%,transparent)] text-[var(--accent)]',
    muted: 'bg-[var(--bg-tertiary)] text-[var(--text-secondary)]',
  };
  return (
    <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium leading-tight ${map[tone] || map.muted}`}>
      {children}
    </span>
  );
}

// ─────────────────────────── 规则编辑器 ───────────────────────────

const RULE_LABEL = { keyword: '关键词/正则', at_me: '被 @', all: '全部消息' };

function defaultRule() {
  return { type: 'keyword', pattern: '', flags: 'i' };
}

function RuleEditor({ rules, selfNames, onChange }) {
  const update = (i, patch) =>
    onChange(rules.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const remove = (i) => onChange(rules.filter((_, idx) => idx !== i));
  const add = (type) => {
    if (type === 'all') return onChange([...rules, { type: 'all' }]);
    if (type === 'at_me') return onChange([...rules, { type: 'at_me', names: [] }]);
    return onChange([...rules, defaultRule()]);
  };

  return (
    <div className="space-y-2">
      {rules.map((rule, i) => (
        <div key={i} className="space-y-2 rounded-xl bg-[var(--bg-tertiary)] p-2.5">
          <div className="flex items-center gap-2">
            <select
              value={rule.type}
              onChange={(e) => {
                const t = e.target.value;
                if (t === 'keyword') update(i, { type: 'keyword', pattern: rule.pattern || '', flags: rule.flags || 'i' });
                else if (t === 'at_me') update(i, { type: 'at_me', names: rule.names || [] });
                else update(i, { type: 'all' });
              }}
              className={INPUT + ' flex-1'}
            >
              {Object.entries(RULE_LABEL).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => remove(i)}
              className="shrink-0 rounded-lg border border-red-500/30 px-2 py-1.5 text-xs text-red-400"
            >
              <Trash2 size={13} />
            </button>
          </div>

          {rule.type === 'keyword' ? (
            <div className="space-y-1">
              <input
                placeholder="输入关键词，如 你好|在吗（多个用 | 分隔，支持正则）"
                value={rule.pattern || ''}
                onChange={(e) => update(i, { pattern: e.target.value })}
                className={
                  INPUT +
                  (rule.invalid ? ' border-red-500/60' : '')
                }
              />
              <div className="flex items-center gap-2">
                <select
                  value={rule.flags === '' ? '' : rule.flags || 'i'}
                  onChange={(e) => update(i, { flags: e.target.value })}
                  title="匹配时是否区分大小写"
                  className={INPUT + ' w-36'}
                >
                  <option value="i">忽略大小写（推荐）</option>
                  <option value="">区分大小写</option>
                </select>
                {rule.invalid ? (
                  <div className="text-[11px] text-red-400">
                    ⚠️ 这条规则不会生效：{rule.invalidReason || '正则无效'}。修正后自动恢复。
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {rule.type === 'at_me' ? (
            <input
              placeholder={`被 @ 的名字，逗号分隔（留空=用全局：${(selfNames || []).join('、')}）`}
              value={(rule.names || []).join(',')}
              onChange={(e) =>
                update(i, {
                  names: e.target.value
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
              className={INPUT}
            />
          ) : null}

          {rule.type === 'all' ? (
            <div className="text-[11px] text-[var(--text-secondary)]">该群所有消息都触发（注意配合限流）。</div>
          ) : null}
        </div>
      ))}

      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => add('keyword')} className="rounded-lg border border-dashed px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
          + 关键词/正则
        </button>
        <button type="button" onClick={() => add('at_me')} className="rounded-lg border border-dashed px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
          + 被 @
        </button>
        <button type="button" onClick={() => add('all')} className="rounded-lg border border-dashed px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
          + 全部消息
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────── 策略编辑器（判定/回复/时机/限流） ───────────────────────────

function PolicyEditor({ value, onChange, selfNames }) {
  const d = value.decision || {};
  const r = value.reply || {};
  const t = value.timing || {};
  const l = value.limits || {};

  const set = (patch) => onChange({ ...value, ...patch });
  const setDecision = (patch) => set({ decision: { ...d, ...patch } });
  const setReply = (patch) => set({ reply: { ...r, ...patch } });
  const setTiming = (patch) => set({ timing: { ...t, ...patch } });
  const setLimits = (patch) => set({ limits: { ...l, ...patch } });

  return (
    <div className="space-y-5">
      {/* 判定 */}
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold tracking-wide text-[var(--accent)]">判定（要不要回）</span>
          <span className="text-[11px] text-[var(--text-secondary)]">能用规则判定的就不用模型</span>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="判定方式" hint="选定后由这一层决定「要不要回」">
            <select value={d.mode || 'rules'} onChange={(e) => setDecision({ mode: e.target.value })} className={INPUT}>
              <option value="rules">按规则判定（不调用模型）</option>
              <option value="llm">交给 AI 判定（每条消息都问模型）</option>
              <option value="rules_then_llm">规则优先，没命中再问 AI</option>
            </select>
          </Field>
          {d.mode !== 'llm' ? (
            <div className="flex items-end gap-3 pb-1">
              <div className="flex items-center gap-2">
                <Toggle on={Boolean(d.requireAll)} onChange={(v) => setDecision({ requireAll: v })} />
                <span className="text-xs text-[var(--text-secondary)]">
                  需要<b>同时</b>满足全部规则（否则任一命中即触发）
                </span>
              </div>
            </div>
          ) : null}
        </div>

        {d.mode === 'llm' ? (
          <div className="rounded-xl bg-[var(--bg-tertiary)] px-3 py-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            已选 <b>AI 判定</b>：每条消息都会交给模型判断要不要回，下面配置的规则不参与判定。
            注意这会让每条消息都消耗一次模型调用，建议配合限流使用。
          </div>
        ) : (
          <RuleEditor
            rules={d.rules || []}
            selfNames={selfNames}
            onChange={(rules) => setDecision({ rules })}
          />
        )}

        {d.mode === 'llm' ? (
          <div className="space-y-2 rounded-xl bg-[var(--bg-tertiary)] p-2.5">
            <div className="text-xs text-[var(--text-secondary)]">AI 判定提示（告诉模型什么情况该回）</div>
            <textarea
              rows={2}
              placeholder="留空用内置默认。如：这条消息是否在向张三提问、需要他本人回应？寒暄/表情/无需回应的消息判为不回。"
              value={d.llmJudge?.prompt || ''}
              onChange={(e) => setDecision({ llmJudge: { ...d.llmJudge, prompt: e.target.value } })}
              className={INPUT}
            />
          </div>
        ) : null}

        {d.mode === 'rules_then_llm' ? (
          <div className="space-y-2 rounded-xl bg-[var(--bg-tertiary)] p-2.5">
            <div className="flex items-center gap-2">
              <Toggle on={Boolean(d.llmJudge?.enabled)} onChange={(v) => setDecision({ llmJudge: { ...d.llmJudge, enabled: v } })} />
              <span className="text-xs text-[var(--text-secondary)]">D 档：规则没命中时，让模型判断是否需要回复</span>
            </div>
            {d.llmJudge?.enabled ? (
              <textarea
                rows={2}
                placeholder="判定提示，如：这条消息是否在向张三提问、需要他本人回应？"
                value={d.llmJudge?.prompt || ''}
                onChange={(e) => setDecision({ llmJudge: { ...d.llmJudge, prompt: e.target.value } })}
                className={INPUT}
              />
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 回复 */}
      <div className="space-y-3 border-t border-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)] pt-4">
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold tracking-wide text-[var(--accent)]">回复（回什么）</span>
          <span className="text-[11px] text-[var(--text-secondary)]">内容动态生成</span>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="生成方式">
            <select value={r.mode || 'llm'} onChange={(e) => setReply({ mode: e.target.value })} className={INPUT}>
              <option value="llm">模型动态生成</option>
              <option value="template">固定模板</option>
            </select>
          </Field>
          <Field label="参考历史条数" hint="生成时携带的最近群聊上下文">
            <input
              type="number"
              value={r.maxContextMessages ?? 30}
              onChange={(e) => setReply({ maxContextMessages: Number(e.target.value) })}
              className={INPUT}
            />
          </Field>
        </div>

        <Field label="系统提示（口吻/人设）">
          <textarea
            rows={3}
            placeholder="留空用内置默认"
            value={r.systemPrompt || ''}
            onChange={(e) => setReply({ systemPrompt: e.target.value })}
            className={INPUT}
          />
        </Field>

        <Field label="模板 / 兜底文案" hint="固定模板直接用；模型生成时作为失败兜底。支持 {sender} {content} {group}">
          <input
            value={r.template || ''}
            onChange={(e) => setReply({ template: e.target.value })}
            className={INPUT}
          />
        </Field>
        <Field label="模型失败兜底文案" hint="留空则用模板文案">
          <input
            value={r.fallbackTemplate || ''}
            onChange={(e) => setReply({ fallbackTemplate: e.target.value })}
            className={INPUT}
          />
        </Field>

        <div className="flex items-center gap-2">
          <Toggle on={Boolean(r.useKnowledge)} onChange={(v) => setReply({ useKnowledge: v })} />
          <span className="text-xs text-[var(--text-secondary)]">
            生成时参考知识库（需配置 GBRAIN_MONITOR_SEARCH_URL，未配置则不生效）
          </span>
        </div>
      </div>

      {/* 时机 */}
      <div className="space-y-3 border-t border-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)] pt-4">
        <span className="text-xs font-bold tracking-wide text-[var(--accent)]">时机</span>
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="回复时机">
            <select value={t.mode || 'immediate'} onChange={(e) => setTiming({ mode: e.target.value })} className={INPUT}>
              <option value="immediate">立即回复（静默 10 秒合并）</option>
              <option value="delayed">延迟回复</option>
            </select>
            <span className="mt-1 block text-[11px] text-[var(--text-secondary)]">
              两种模式都会先等：期间每来一条要回的新消息就重新计时，到期后把语义相近的连续消息合并成一次回复；这期间你手动回了就不自动回。
            </span>
          </Field>
          {t.mode === 'delayed' ? (
            <Field label="延迟秒数">
              <input
                type="number"
                value={t.delaySeconds ?? 0}
                onChange={(e) => setTiming({ delaySeconds: Number(e.target.value) })}
                className={INPUT}
              />
            </Field>
          ) : null}
        </div>
      </div>

      {/* 限流 */}
      <div className="space-y-3 border-t border-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)] pt-4">
        <span className="text-xs font-bold tracking-wide text-[var(--accent)]">限流</span>
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="每小时最多回复（0=不限）">
            <input
              type="number"
              value={l.maxPerHour ?? 10}
              onChange={(e) => setLimits({ maxPerHour: Number(e.target.value) })}
              className={INPUT}
            />
          </Field>
          <Field label="每天最多回复（0=不限）">
            <input
              type="number"
              value={l.maxPerDay ?? 50}
              onChange={(e) => setLimits({ maxPerDay: Number(e.target.value) })}
              className={INPUT}
            />
          </Field>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── 页面 ───────────────────────────

function fmtAge(ms) {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  return `${Math.round(s / 3600)} 小时前`;
}

function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

const STATUS_META = {
  sent: { label: '已回复', tone: 'green' },
  'send-failed': { label: '发送失败', tone: 'red' },
  'rate-limited': { label: '限流跳过', tone: 'muted' },
  'judged-no': { label: '判定不回', tone: 'muted' },
  'needs-llm': { label: '待模型判定', tone: 'accent' },
  'empty-reply': { label: '空回复', tone: 'muted' },
};

// ─────────────────────────── 群聊体温计 ───────────────────────────

const TIER_META = {
  fire: { emoji: '🔥', label: '火热' },
  warm: { emoji: '🙂', label: '平稳' },
  cool: { emoji: '❄️', label: '转凉' },
  ice: { emoji: '🧊', label: '冰点' },
  new: { emoji: '🌱', label: '新群' },
  quiet: { emoji: '💤', label: '沉寂' },
};

function fmtPulseTime(ms) {
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      hour12: false,
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

function PulseEmpty({ children }) {
  return (
    <div className="rounded-xl border border-dashed px-3 py-3 text-center text-xs text-[var(--text-secondary)]">
      {children}
    </div>
  );
}

/** 单群详情：消失的人 / 悬空 @ / 重复问题 三段。 */
function PulseDetail({ g }) {
  return (
    <div className="mt-2 space-y-3 border-t border-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)] pt-3">
      <div>
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
          <UserX size={13} /> 消失的人（基线 4 周活跃 → 近周淡出）
        </div>
        {g.vanishing.length ? (
          <div className="space-y-1">
            {g.vanishing.map((v) => (
              <div key={v.name} className="flex items-center gap-2 rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5 text-xs">
                <span className="font-medium text-[var(--text-primary)]">{v.name}</span>
                <span className="text-[var(--text-secondary)]">
                  已 {v.daysSilent} 天没说话 · 基线 {v.baseline} 条 → 近周 {v.recent} 条
                </span>
              </div>
            ))}
          </div>
        ) : (
          <PulseEmpty>暂时没有要告别的面孔，大家都还在。</PulseEmpty>
        )}
      </div>

      <div>
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
          <AtSign size={13} /> 悬空 @（被点名 24 小时内没人应）
        </div>
        {g.danglingMentions.length ? (
          <div className="space-y-1">
            {g.danglingMentions.map((d, i) => (
              <div key={i} className="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-[var(--text-primary)]">
                    {d.by} → <span className="text-[var(--accent)]">@{d.mention}</span>
                  </span>
                  <span className="ml-auto shrink-0 text-[10px] text-[var(--text-secondary)]">
                    {fmtPulseTime(d.at)}
                  </span>
                </div>
                <div className="mt-0.5 truncate text-[var(--text-secondary)]">{d.excerpt}</div>
              </div>
            ))}
          </div>
        ) : (
          <PulseEmpty>没有石沉大海的 @，点名的都有人接。</PulseEmpty>
        )}
        {g.unresolvedMentions > 0 ? (
          <div className="mt-1 text-[10px] text-[var(--text-secondary)]">
            另有 {g.unresolvedMentions} 条 @ 了群里从没发过言的人（无法追踪是否已回，未计入）。
          </div>
        ) : null}
      </div>

      <div>
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
          <Repeat2 size={13} /> 反复被问（出现 ≥2 次，值得沉淀进文档）
        </div>
        {g.repeatedQuestions.length ? (
          <div className="space-y-1">
            {g.repeatedQuestions.map((q, i) => (
              <div key={i} className="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5 text-xs">
                <div className="flex items-center gap-2">
                  <Tag tone="accent">×{q.count}</Tag>
                  <span className="truncate font-medium text-[var(--text-primary)]">{q.samples[0]}</span>
                  <span className="ml-auto shrink-0 text-[10px] text-[var(--text-secondary)]">
                    最近 {fmtPulseTime(q.lastAt)}
                  </span>
                </div>
                <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">
                  问过的人：{q.askers.join('、')}
                  {q.samples.length > 1 ? ` · 其他问法：${q.samples.slice(1).join(' / ')}` : ''}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <PulseEmpty>近周没有重复出现的问题。</PulseEmpty>
        )}
      </div>
    </div>
  );
}

/** 群聊体温计卡片：拉取 /api/dingtalk-monitor/pulse，只读展示，不做任何发送。 */
function PulseSection() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const [openId, setOpenId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/dingtalk-monitor/pulse', { cache: 'no-store' });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
      setData(body);
    } catch (e) {
      setError(String(e.message || e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const groups = data?.groups || [];

  return (
    <section className={CARD + ' p-4'}>
      <div className="mb-1 flex items-center gap-2">
        <Thermometer size={15} className="text-[var(--text-secondary)]" />
        <span className="text-sm font-semibold">群聊体温计</span>
        <Tag tone="muted">近 {data?.windowDays || 7} 天 vs 前 4 周</Tag>
        <button onClick={load} disabled={loading} className="ml-auto text-[var(--text-secondary)]" title="刷新">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>
      <p className="mb-3 text-[11px] leading-relaxed text-[var(--text-secondary)]">
        全部群聊的活跃度周报：谁在消失、哪些 @ 没人回、哪些问题被反复问（该沉淀成文档了）。
        只读分析 bridge 采集到的消息，不做任何发送。
      </p>

      {error ? (
        <div className="rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-400">{error}</div>
      ) : null}

      {!error && !data && loading ? (
        <div className="text-xs text-[var(--text-secondary)]">正在分析群消息…</div>
      ) : null}

      {data && groups.length === 0 ? (
        <PulseEmpty>
          没有可分析的群聊数据。确认 dingtalk-bridge 在采集、且群里有近 5 周的消息。
        </PulseEmpty>
      ) : null}

      <div className="space-y-2">
        {groups.map((g) => {
          const tier = TIER_META[g.temp.tier] || TIER_META.quiet;
          const open = openId === g.conversationId;
          return (
            <div key={g.conversationId} className="rounded-xl bg-[var(--bg-tertiary)]">
              <button
                type="button"
                onClick={() => setOpenId(open ? null : g.conversationId)}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-left"
              >
                <span className="text-base leading-none">{tier.emoji}</span>
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--text-primary)]">
                  {g.title}
                </span>
                <span className="shrink-0 text-[11px] text-[var(--text-secondary)]">
                  {g.temp.count} 条 · {g.temp.speakers} 人 · 日均 {g.temp.perDay}
                  {g.temp.ratio != null ? ` · 环比 ${Math.round(g.temp.ratio * 100)}%` : ''}
                </span>
                {open ? (
                  <ChevronDown size={14} className="shrink-0 text-[var(--text-secondary)]" />
                ) : (
                  <ChevronRight size={14} className="shrink-0 text-[var(--text-secondary)]" />
                )}
              </button>
              {open ? <div className="px-3 pb-3"><PulseDetail g={g} /></div> : null}
            </div>
          );
        })}
      </div>

      {data?.generatedAt ? (
        <div className="mt-2 text-[11px] text-[var(--text-secondary)]">
          分析时间：{fmtPulseTime(data.generatedAt)}
          {data.cached ? '（5 分钟缓存）' : ''}
        </div>
      ) : null}
    </section>
  );
}

export default function DingtalkMonitorPage() {
  const [settings, setSettings] = useState(null);
  const [meta, setMeta] = useState({ storage: null, readError: null });
  const [settingsError, setSettingsError] = useState(null);
  const [status, setStatus] = useState(null);
  const [models, setModels] = useState([]);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);
  const [cooldownMs, setCooldownMs] = useState(0);
  const [statusAt, setStatusAt] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const [conversations, setConversations] = useState([]);
  const [convQuery, setConvQuery] = useState('');
  const [manualId, setManualId] = useState('');
  const [manualName, setManualName] = useState('');
  const [openGroup, setOpenGroup] = useState(null);
  const toastTimer = useRef(null);

  const flash = useCallback((message, tone = 'ok') => {
    setToast({ message, tone });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3500);
  }, []);

  // 本地优先：设置是纯 UI 配置（群策略/MCP 地址/环境变量名，无密钥明文），
  // 用 localStorage 快照立即渲染，网络返回后在后台校准。结构不合法的快照
  // 直接丢弃，宁可等网络也不能拿坏数据渲染。
  const cacheSettings = useCallback((data) => {
    try {
      window.localStorage.setItem(
        SETTINGS_CACHE_KEY,
        JSON.stringify(data),
      );
    } catch {
      /* 配额满/隐私模式：缓存是优化不是依赖 */
    }
  }, []);

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/dingtalk-monitor/settings', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setSettings(data);
      setMeta({ storage: data.storage, readError: data.readError });
      setSettingsError(null);
      cacheSettings(data);
    } catch (error) {
      // 之前这里没有 catch：fetch 一失败页面就永久卡在加载行（未处理的
      // promise rejection + 永不出现的 settings）。现在保留旧值/快照并给出
      // 可重试的错误提示。
      setSettingsError(String(error?.message || error));
    }
  }, [cacheSettings]);

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/dingtalk-monitor/status?auditLimit=60', { cache: 'no-store' });
      const data = await res.json();
      setStatus(data);
      setStatusAt(Date.now());
      const cu = data.health?.cooldownUntil;
      setCooldownMs(cu ? Math.max(0, cu - Date.now()) : 0);
      if (Array.isArray(data.modelVariables)) setModels(data.modelVariables);
    } catch {
      /* 状态读取失败保留旧值 */
    }
  }, []);

  useEffect(() => {
    // 同步读快照：命中时本帧就有内容可渲染，不等 /settings 往返。
    try {
      const raw = window.localStorage.getItem(SETTINGS_CACHE_KEY);
      if (raw) {
        const cached = JSON.parse(raw);
        if (
          cached &&
          typeof cached === 'object' &&
          Array.isArray(cached.groups)
        ) {
          setSettings(cached);
        }
      }
    } catch {
      /* 快照损坏/不可用：静默走网络 */
    }
    loadSettings();
    loadStatus();
    const timer = setInterval(loadStatus, POLL_MS);
    return () => clearInterval(timer);
  }, [loadSettings, loadStatus]);

  const save = useCallback(
    async (next) => {
      setBusy(true);
      try {
        const body = next ? { settings: next } : { settings };
        const res = await fetch('/api/dingtalk-monitor/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        if (data.error) {
          flash(data.error, 'err');
          return;
        }
        setSettings(data);
        setMeta({ storage: data.storage, readError: data.readError });
        setSettingsError(null);
        cacheSettings(data);
        setDirty(false);
        flash('已保存');
        loadStatus();
      } catch (e) {
        flash(String(e.message || e), 'err');
      } finally {
        setBusy(false);
      }
    },
    [settings, flash, loadStatus, cacheSettings],
  );

  const setTop = (patch) => {
    setSettings((s) => ({ ...s, ...patch }));
    setDirty(true);
  };
  const setDefaults = (v) => setTop({ defaults: v });
  const setGlobal = (patch) => setTop({ global: { ...settings.global, ...patch } });
  const mcpCfg = settings?.global?.mcp || {};
  const setMcp = (patch) => setGlobal({ mcp: { ...mcpCfg, ...patch } });
  const setMcpServer = (id, patch) =>
    setMcp({
      servers: (mcpCfg.servers || []).map((s) => (s.id === id ? { ...s, ...patch } : s)),
    });

  const groupById = useMemo(() => {
    const m = new Map();
    for (const g of settings?.groups || []) m.set(g.id, g);
    return m;
  }, [settings]);

  // 历史遗留：早期把自己填的"会话名"当 id 存进来的条目，永远收不到消息，提示清理。
  const badGroups = useMemo(
    () => (settings?.groups || []).filter((g) => !String(g.id || '').startsWith('cid')),
    [settings],
  );

  const updateGroup = (id, patch) =>
    setTop({ groups: settings.groups.map((g) => (g.id === id ? { ...g, ...patch } : g)) });
  const removeGroup = (id) => setTop({ groups: settings.groups.filter((g) => g.id !== id) });

  const addGroup = (id, name, type) => {
    const gid = String(id || '').trim();
    if (!gid) {
      flash('请选择会话，或填写会话名 / openConversationId', 'err');
      return;
    }
    // id 必须是钉钉的 openConversationId（cid 开头）。以前把手填的"会话名"
    // 当成 id 存进去，会生成一条没有名字的垃圾会话，再加同名还会误报"已存在"。
    if (!gid.startsWith('cid')) {
      flash(`「${gid}」不是会话 id——想按名字添加就直接点「按名字添加」`, 'err');
      return;
    }
    if (groupById.has(gid)) {
      flash('这个会话已经在列表里了', 'err');
      return;
    }
    const dupName = (settings.groups || []).find(
      (g) => String(g.name || '').trim() && String(g.name || '').trim() === String(name || '').trim(),
    );
    if (dupName) {
      flash(`「${name}」已经在列表里了`, 'err');
      return;
    }
    const g = {
      id,
      name: name || '',
      ...(type === 'group' || type === 'single' ? { type } : {}),
      enabled: true,
      decision: settings.defaults.decision,
      reply: settings.defaults.reply,
      timing: settings.defaults.timing,
      limits: settings.defaults.limits,
    };
    setTop({ groups: [...settings.groups, g] });
    flash('已添加，记得点保存');
  };

  const loadConversations = async (q) => {
    try {
      const res = await fetch(
        `/api/dingtalk/conversations?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}`,
        { cache: 'no-store' },
      );
      const data = await res.json();
      setConversations(data.conversations || []);
    } catch {
      setConversations([]);
    }
  };

  /**
   * 按会话名添加。命中一个就直接加；命中多个就列出让对方挑；一个都没有就明确报错。
   * 名字精确匹配优先（避免"叶"匹配出一堆）。
   */
  const addByName = async (input) => {
    const q = String(input || '').trim();
    if (!q) {
      flash('请输入会话名', 'err');
      return;
    }
    if (q.startsWith('cid')) {
      addGroup(q, '');
      return;
    }
    try {
      const res = await fetch(
        `/api/dingtalk/conversations?limit=100&q=${encodeURIComponent(q)}`,
        { cache: 'no-store' },
      );
      const data = await res.json();
      const all = data.conversations || [];
      const pool = all.some((c) => String(c.title || '').trim() === q)
        ? all.filter((c) => String(c.title || '').trim() === q)
        : all.filter((c) => String(c.title || '').includes(q));
      if (!pool.length) {
        flash(`没找到叫「${q}」的会话，换个关键词或用 cid 添加`, 'err');
        return;
      }
      const fresh = pool.filter((c) => !groupById.has(c.openConversationId));
      if (!fresh.length) {
        flash(`「${q}」已经在列表里了`, 'err');
        return;
      }
      if (fresh.length === 1) {
        addGroup(fresh[0].openConversationId, fresh[0].title || q, fresh[0].type);
        return;
      }
      // 多个候选：把列表打开显示这几个，让用户点选。
      setConversations(fresh);
      setConvQuery(q);
      setShowPicker(true);
      flash(`「${q}」匹配到 ${fresh.length} 个会话，从下面的列表里选一个`, 'err');
    } catch {
      flash('查询会话失败，请重试', 'err');
    }
  };

  if (!settings) {
    // 没有快照也没有网络结果时的兜底：给出明确错误 + 重试，而不是永久
    // 卡在加载行（旧实现 fetch 失败会静默挂死在这里）。
    return (
      <div className="flex flex-col items-start gap-3 p-8">
        <div className="text-sm text-[var(--text-secondary)]">
          {settingsError
            ? `监视配置加载失败：${settingsError}`
            : '正在加载监视配置…'}
        </div>
        {settingsError ? (
          <button
            type="button"
            onClick={() => {
              setSettingsError(null);
              loadSettings();
            }}
            className="rounded-lg border border-[var(--outline-variant)] px-3 py-1.5 text-sm text-[var(--text-primary)] hover:bg-[var(--surface-container-high)]"
          >
            重试
          </button>
        ) : null}
      </div>
    );
  }

  const service = status?.service || {};
  const health = status?.health || {};
  const listening = status?.listeners?.length || 0;

  // 一句话说清"现在到底会不会回、为什么不会回"——这是页面最该回答的问题。
  let healthLine;
  let healthTone; // ok | warn | err | muted
  if (!settings.enabled) {
    healthLine = '总开关已关闭：不会监听、也不会回复。打开下面的总开关即可生效。';
    healthTone = 'muted';
  } else if (!service.running) {
    healthLine = '监控服务未在线（容器没在跑），请先启动服务。';
    healthTone = 'err';
  } else if (listening > 0 && health.busReady) {
    healthLine = `正在监听 ${listening} 个会话（群聊+单聊），消息命中判定规则就会自动回复。`;
    healthTone = 'ok';
  } else if (cooldownMs > 0) {
    healthLine = `订阅被钉钉限流冷却中，约 ${Math.ceil(cooldownMs / 60000)} 分钟后自动重试，无需操作。`;
    healthTone = 'warn';
  } else if (health.lastError) {
    healthLine = health.lastError.message;
    healthTone = 'err';
  } else if (listening > 0) {
    healthLine = `已启动 ${listening} 个监听，正在等待事件总线连接…`;
    healthTone = 'warn';
  } else {
    healthLine = '事件总线尚未就绪，正在自动重试…';
    healthTone = 'warn';
  }
  const HEALTH_TONE = {
    ok: 'bg-green-500/10 text-green-400',
    warn: 'bg-yellow-500/10 text-yellow-400',
    err: 'bg-red-500/10 text-red-400',
    muted: 'bg-[var(--bg-tertiary)] text-[var(--text-secondary)]',
  };

  return (
    <div className="min-h-full bg-[var(--bg-primary)]">
      <div className="mx-auto max-w-3xl space-y-6 px-4 pb-32 pt-5">
        <header className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--accent)] text-white">
            <Bot size={20} />
          </div>
          <div className="flex-1">
            <h1 className="text-xl font-bold text-[var(--text-primary)]">消息监控</h1>
            <p className="text-xs text-[var(--text-secondary)]">
              监视指定钉钉<b>群</b>，命中判断规则后，用模型动态生成内容、以你本人账号自动回复
            </p>
          </div>
          <button
            onClick={() => save()}
            disabled={busy || !dirty}
            className="flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            <Save size={15} /> {busy ? '保存中…' : dirty ? '保存' : '已保存'}
          </button>
        </header>

        {meta.readError ? (
          <div className="rounded-xl bg-yellow-500/10 px-3 py-2 text-xs text-yellow-400">{meta.readError}</div>
        ) : null}
        {meta.storage ? (
          <div className="text-[11px] text-[var(--text-secondary)]">配置存储：{meta.storage}</div>
        ) : null}

        {/* 一眼看清：现在会不会回、为什么不会回 */}
        <div className={`flex items-start gap-2 rounded-xl px-3 py-2.5 text-sm ${HEALTH_TONE[healthTone]}`}>
          {healthTone === 'ok' ? (
            <CheckCircle2 size={16} className="mt-0.5 shrink-0" />
          ) : healthTone === 'err' ? (
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          ) : (
            <Info size={16} className="mt-0.5 shrink-0" />
          )}
          <div className="leading-relaxed">
            {healthLine}
          </div>
        </div>

        {/* ───────── 承诺台账（promise-keeper） ───────── */}
        <PromiseLedger />

        {/* ───────── 运行状态 ───────── */}
        <section className={CARD + ' p-4'}>
          <div className="mb-3 flex items-center gap-2">
            <Activity size={15} className="text-[var(--text-secondary)]" />
            <span className="text-sm font-semibold">运行状态</span>
            <span className="ml-auto text-xs text-[var(--text-secondary)]">
              {statusAt ? `更新于 ${fmtTime(statusAt)}` : ''}
            </span>
            <button onClick={loadStatus} className="text-[var(--text-secondary)]" title="刷新">
              <RefreshCw size={14} />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="flex items-center gap-2 rounded-xl bg-[var(--bg-tertiary)] px-3 py-2.5">
              {service.running ? (
                <CheckCircle2 size={16} className="text-green-400" />
              ) : (
                <XCircle size={16} className="text-red-400" />
              )}
              <span className="text-sm">{service.running ? '监控进程在线' : '监控进程离线'}</span>
            </div>
            <div className="rounded-xl bg-[var(--bg-tertiary)] px-3 py-2.5 text-sm">
              <div className="text-[11px] text-[var(--text-secondary)]">事件总线</div>
              {health.busReady ? '已连接' : cooldownMs > 0 ? '冷却中' : '未连接'}
            </div>
            <div className="rounded-xl bg-[var(--bg-tertiary)] px-3 py-2.5 text-sm">
              <div className="text-[11px] text-[var(--text-secondary)]">在听的会话</div>
              {listening} 个
            </div>
            <div className="rounded-xl bg-[var(--bg-tertiary)] px-3 py-2.5 text-sm">
              <div className="text-[11px] text-[var(--text-secondary)]">已回复</div>
              本时 {status?.counts?.sentLastHour ?? 0} · 今日 {status?.counts?.sentLastDay ?? 0}
            </div>
          </div>

          <div className="mt-2 text-[11px] text-[var(--text-secondary)]">
            最后心跳：{fmtAge(service.heartbeatAgeMs)}
          </div>

          <div className="mt-3 flex items-center gap-3">
            <Toggle on={Boolean(settings.enabled)} onChange={(v) => { setTop({ enabled: v }); save({ ...settings, enabled: v }); }} />
            <span className="text-sm">
              总开关 {settings.enabled ? '已启用' : '已停用'}
              <span className="ml-2 text-[11px] text-[var(--text-secondary)]">
                {settings.enabled ? '有群在监听后即可生效' : '停用后服务停止全部监听（保持空转）'}
              </span>
            </span>
          </div>

          {!service.running ? (
            <div className="mt-3 rounded-xl bg-yellow-500/10 px-3 py-2 text-xs leading-relaxed text-yellow-400">
              服务未在线。在主机上启动/重启：
              <code className="ml-1 rounded bg-black/30 px-1.5 py-0.5">
                cd /path/to/workdash && docker compose up -d dingtalk-monitor
              </code>
            </div>
          ) : null}

          {status?.model ? (
            <div className="mt-3 text-[11px] text-[var(--text-secondary)]">
              模型变量：{status.model.variable}
              {status.model.unresolved
                ? '（未在中枢找到，回复会走模板兜底）'
                : ` → ${status.model.model}`}
            </div>
          ) : (
            <div className="mt-3 text-[11px] text-yellow-400">尚未选择模型变量，回复会走模板兜底。</div>
          )}

          {status?.listeners?.length ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {status.listeners.map((l) => (
                <Tag key={l.id} tone="accent">
                  在听：{l.name || l.id}
                </Tag>
              ))}
            </div>
          ) : null}
        </section>

        {/* ───────── 群聊体温计 ───────── */}
        <PulseSection />

        {/* ───────── 配置管理 ───────── */}
        <section className={CARD + ' p-4'}>
          <div className="mb-1 flex items-center gap-2">
            <Bot size={15} className="text-[var(--text-secondary)]" />
            <span className="text-sm font-semibold">配置管理</span>
          </div>
          <p className="mb-3 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            顺序是：① 选模型 → ② 加入要监视的会话（群聊/单聊）→ ③ 为每个会话设定「<b>判断要不要回</b> →
            <b>回什么</b>（内容由模型动态生成）→ <b>什么时候发</b> → <b>限流</b>」。
            最后打开顶部总开关并保存即可生效。默认策略会被新加入的会话沿用，可对单个会话单独改。
          </p>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="模型（来自模型中枢）" hint="全局一个模型；密钥只留在中枢。回复内容由它动态生成">
              <select
                value={settings.model?.variable || ''}
                onChange={(e) => setTop({ model: { source: 'hub', variable: e.target.value } })}
                className={INPUT}
              >
                <option value="">（未选择）</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                    {m.model ? ` · ${m.model}` : ''}
                    {m.hasKey ? '' : '（无密钥）'}
                  </option>
                ))}
              </select>
            </Field>
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Toggle on={settings.global?.aiTag !== false} onChange={(v) => setGlobal({ aiTag: v })} />
                <span className="text-xs text-[var(--text-secondary)]">发送时带「AI 发送」角标（透明起见，默认带）</span>
              </div>
              <div className="flex items-center gap-2">
                <Toggle on={settings.global?.audit !== false} onChange={(v) => setGlobal({ audit: v })} />
                <span className="text-xs text-[var(--text-secondary)]">写审计日志</span>
              </div>
              <div className="flex items-center gap-2">
                <Toggle on disabled onChange={() => {}} />
                <span className="text-xs text-[var(--text-secondary)]">回环保护（不回自己/机器人，恒开）</span>
              </div>
              <div className="flex items-center gap-2">
                <Toggle
                  on={settings.global?.uncertainSkip !== false}
                  onChange={(v) => setGlobal({ uncertainSkip: v })}
                />
                <span className="text-xs text-[var(--text-secondary)]">
                  本人行动/承诺类消息不代答（要你本人做的事或表态，模型保持沉默，不代你答应/拒绝）
                </span>
              </div>
            </div>
          </div>

          <div className="mt-4">
            <Field
              label="说话风格档案"
              hint="拼进系统提示词，决定模型怎么说话（语气、长度、用词）。留空则不加风格约束"
            >
              <textarea
                rows={9}
                value={settings.global?.styleProfile ?? ''}
                onChange={(e) => setGlobal({ styleProfile: e.target.value })}
                placeholder="例：极短，2~8 字；被问「在吗」只回「在」「干啥」；基本不用标点…"
                className={INPUT + ' font-mono text-[11px] leading-relaxed'}
              />
            </Field>
          </div>


          <div className="mt-4">
            <div className="mb-2 flex items-center gap-2">
              <Toggle on={mcpCfg.enabled === true} onChange={(v) => setMcp({ enabled: v })} />
              <span className="text-xs font-bold tracking-wide text-[var(--text-secondary)]">
                只读 MCP 工具（模型自己决定查不查）
              </span>
              <span className="ml-auto text-[11px] text-[var(--text-secondary)]">
                已开放 {status?.mcp?.toolCount ?? 0} 个只读工具
              </span>
            </div>
            <p className="mb-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              回复前模型可以自己调用只读工具查作业/课表/聊天记录/长期记忆，查到就按资料回答。
              只做一轮调用，失败自动退回普通生成。写操作的工具不会被加载（服务端也只发只读 token）。
            </p>
            <div className="space-y-2">
              {(mcpCfg.servers || []).map((server) => {
                const live = (status?.mcp?.servers || []).find((s) => s.id === server.id);
                return (
                  <div key={server.id} className="rounded-xl bg-[var(--bg-secondary)] px-3 py-2">
                    <div className="flex items-center gap-2">
                      <Toggle
                        on={server.enabled !== false}
                        onChange={(v) => setMcpServer(server.id, { enabled: v })}
                      />
                      <span className="text-xs font-medium">{server.name || server.id}</span>
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        {live
                          ? live.ok
                            ? `${live.toolCount} 个工具`
                            : `连接失败：${live.error}`
                          : '未检测'}
                      </span>
                      <span className="ml-auto font-mono text-[10px] text-[var(--text-secondary)]">
                        {server.id}
                      </span>
                    </div>
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      <input
                        value={server.url || ''}
                        onChange={(e) => setMcpServer(server.id, { url: e.target.value })}
                        placeholder="http://host:port/mcp"
                        className={INPUT + ' font-mono text-[11px]'}
                      />
                      <input
                        value={(server.allow || []).join(', ')}
                        onChange={(e) =>
                          setMcpServer(server.id, {
                            allow: e.target.value
                              .split(/[,，\s]+/)
                              .map((s) => s.trim())
                              .filter(Boolean),
                          })
                        }
                        placeholder="工具白名单（留空=服务端标注只读的都放开）"
                        className={INPUT + ' font-mono text-[11px]'}
                      />
                    </div>
                    {live?.tools?.length ? (
                      <div className="mt-1 font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]">
                        {live.tools.join(' · ')}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-4">
              <Field label="每次最多调用" hint="1~8，含并行调用">
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={mcpCfg.maxCalls ?? 3}
                  onChange={(e) => setMcp({ maxCalls: Number(e.target.value) })}
                  className={INPUT}
                />
              </Field>
              <Field label="单次超时(ms)" hint="工具握手/调用超时">
                <input
                  type="number"
                  min={1000}
                  max={20000}
                  step={500}
                  value={mcpCfg.timeoutMs ?? 6000}
                  onChange={(e) => setMcp({ timeoutMs: Number(e.target.value) })}
                  className={INPUT}
                />
              </Field>
            </div>
            <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
              token 不在这里配置：GBrain 用 read 作用域 token，WorkDash 用 AGENT_API_TOKEN，
              放在 vault 的 <code>.workdash/dingtalk-monitor-mcp.json</code>（不会进知识库同步）。
            </p>
          </div>

          <div className="mt-4">
            <div className="mb-2 flex items-center gap-2">
              <span className="text-xs font-bold tracking-wide text-[var(--text-secondary)]">全局默认策略（新建的群默认沿用）</span>
              <button
                type="button"
                onClick={() => {
                  if (!window.confirm('确定把下面的全局默认策略覆写到全部会话吗？每个会话现有的判定规则、回复、时机、限流设置都会被覆盖。')) return;
                  const d = settings.defaults;
                  setTop({
                    groups: settings.groups.map((g) => ({
                      ...g,
                      decision: JSON.parse(JSON.stringify(d.decision)),
                      reply: JSON.parse(JSON.stringify(d.reply)),
                      timing: JSON.parse(JSON.stringify(d.timing)),
                      limits: JSON.parse(JSON.stringify(d.limits)),
                    })),
                  });
                  flash(`已把全局策略覆写到 ${settings.groups.length} 个会话，记得点保存`);
                }}
                className="ml-auto rounded-lg border border-[var(--accent)]/40 px-2.5 py-1 text-[11px] text-[var(--accent)]"
              >
                一键覆写到全部会话
              </button>
            </div>
            <div className="rounded-2xl bg-[var(--bg-secondary)] p-3">
              <PolicyEditor value={settings.defaults} onChange={setDefaults} selfNames={settings.global?.selfNames} />
            </div>
          </div>

          <div className="mt-5 space-y-3">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold tracking-wide text-[var(--text-secondary)]">
                监视的会话（{settings.groups.length}）
              </span>
              <button
                onClick={() => {
                  setShowPicker((v) => !v);
                  if (!showPicker) loadConversations('');
                }}
                className="ml-auto flex items-center gap-1 rounded-lg border border-dashed px-2.5 py-1.5 text-xs text-[var(--text-secondary)]"
              >
                <Plus size={13} /> 添加会话
              </button>
            </div>

            {badGroups.length ? (
              <div className="flex items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/5 px-3 py-2">
                <div className="flex-1 text-[11px] leading-relaxed text-red-500">
                  有 {badGroups.length} 条会话的 id 不是合法的 openConversationId
                  （{badGroups.map((g) => g.name || g.id).join('、')}），这种会话永远收不到消息——
                  之前把「会话名」填进了手动 id 框就会这样。删掉后用上面的「按名字添加」重新加。
                </div>
                <button
                  onClick={() => {
                    setTop({ groups: settings.groups.filter((g) => String(g.id).startsWith('cid')) });
                    flash('已移除无效会话，记得点保存');
                  }}
                  className="shrink-0 rounded-lg border border-red-500/40 px-2 py-1 text-[11px] text-red-500"
                >
                  移除无效项
                </button>
              </div>
            ) : null}

            {showPicker ? (
              <div className="space-y-2 rounded-2xl bg-[var(--bg-tertiary)] p-3">
                <div className="text-[11px] text-[var(--text-secondary)]">
                  群聊和单聊都可以监视。单聊里「被 @」规则不生效（私聊没人 @ 你），请用关键词或全部消息。
                </div>
                <div className="flex gap-2">
                  <input
                    placeholder="搜索群名 / 人名…"
                    value={convQuery}
                    onChange={(e) => {
                      setConvQuery(e.target.value);
                      loadConversations(e.target.value);
                    }}
                    className={INPUT + ' flex-1'}
                  />
                  <button
                    onClick={() => loadConversations(convQuery)}
                    className="shrink-0 rounded-lg border px-3 text-xs"
                  >
                    重新加载
                  </button>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  采集到的会话 {conversations.length} 个，已在监视列表的已置灰。
                </div>
                <div className="max-h-56 space-y-1 overflow-y-auto">
                  {conversations.length ? (
                    conversations.map((c) => (
                      <button
                        key={c.openConversationId}
                        onClick={() => addGroup(c.openConversationId, c.title || '', c.type)}
                        disabled={groupById.has(c.openConversationId)}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-black/5 disabled:opacity-40 dark:hover:bg-white/5"
                      >
                        <span className="flex-1 truncate">{c.title || c.openConversationId}</span>
                        <Tag tone={c.type === 'group' ? 'accent' : 'muted'}>
                          {c.type === 'group' ? '群聊' : c.type === 'single' ? '单聊' : c.type || '未知'}
                        </Tag>
                        {groupById.has(c.openConversationId) ? (
                          <span className="shrink-0 text-[10px] text-[var(--text-secondary)]">已添加</span>
                        ) : null}
                      </button>
                    ))
                  ) : (
                    <div className="px-2 py-1 text-xs text-[var(--text-secondary)]">
                      没有会话（采集器可能还没入库）。也可以直接手填 openConversationId。
                    </div>
                  )}
                </div>
                <div className="space-y-2 border-t border-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)] pt-2">
                  <div className="flex gap-2">
                    <input
                      placeholder="按名字添加：输入会话名（群名 / 人名）"
                      value={manualName}
                      onChange={(e) => setManualName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !isImeComposing(e)) {
                          const v = manualName.trim();
                          setManualName('');
                          addByName(v);
                        }
                      }}
                      className={INPUT + ' flex-1'}
                    />
                    <button
                      onClick={() => {
                        const v = manualName.trim();
                        setManualName('');
                        addByName(v);
                      }}
                      className="shrink-0 rounded-lg border px-3 text-xs"
                    >
                      按名字添加
                    </button>
                  </div>
                  <div className="flex gap-2">
                    <input
                      placeholder="或粘贴 openConversationId（cid…）"
                      value={manualId}
                      onChange={(e) => setManualId(e.target.value)}
                      className={INPUT + ' flex-1'}
                    />
                    <button
                      onClick={() => {
                        addGroup(manualId.trim(), '');
                        setManualId('');
                      }}
                      className="shrink-0 rounded-lg border px-3 text-xs"
                    >
                      添加 cid
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            {settings.groups.length === 0 ? (
              <div className="rounded-xl border border-dashed px-3 py-6 text-center text-xs text-[var(--text-secondary)]">
                还没监视任何会话。点「添加会话」从列表选，或手填 openConversationId。
              </div>
            ) : null}

            {settings.groups.map((g) => {
              const live = Boolean(health.busReady) && (status?.listeners || []).some((l) => l.id === g.id);
              const open = openGroup === g.id;
              const isSingle = g.type === 'single';
              return (
                <div key={g.id} className="rounded-2xl bg-[var(--bg-secondary)] p-3">
                  <div className="flex items-center gap-2">
                    <Toggle on={g.enabled} onChange={(v) => updateGroup(g.id, { enabled: v })} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium">{g.name || g.id}</span>
                        <Tag tone={isSingle ? 'muted' : 'accent'}>{isSingle ? '单聊' : '群聊'}</Tag>
                        {live ? <Tag tone="green">监听中</Tag> : null}
                        {!g.enabled ? <Tag>已停用</Tag> : null}
                      </div>
                      <div className="truncate text-[10px] text-[var(--text-secondary)]">{g.id}</div>
                    </div>
                    <button
                      onClick={() => setOpenGroup(open ? null : g.id)}
                      className="rounded-lg border px-2 py-1 text-xs"
                    >
                      {open ? '收起' : '编辑'}
                    </button>
                    <button
                      onClick={() => removeGroup(g.id)}
                      className="rounded-lg border border-red-500/30 px-2 py-1 text-xs text-red-400"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>

                  {open ? (
                    <div className="mt-3 space-y-2">
                      {isSingle ? (
                        <div className="rounded-xl bg-[var(--bg-tertiary)] px-3 py-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                          这是<b>单聊</b>：私聊里没人 @ 你，「被 @」规则不会生效，建议用「关键词」或「全部消息」判定。
                        </div>
                      ) : null}
                      <Field label="备注名">
                        <input value={g.name} onChange={(e) => updateGroup(g.id, { name: e.target.value })} className={INPUT} />
                      </Field>
                      <PolicyEditor
                        value={g}
                        onChange={(v) =>
                          updateGroup(g.id, {
                            decision: v.decision,
                            reply: v.reply,
                            timing: v.timing,
                            limits: v.limits,
                          })
                        }
                        selfNames={settings.global?.selfNames}
                      />
                      <button
                        onClick={() =>
                          updateGroup(g.id, {
                            decision: settings.defaults.decision,
                            reply: settings.defaults.reply,
                            timing: settings.defaults.timing,
                            limits: settings.defaults.limits,
                          })
                        }
                        className="rounded-lg border border-dashed px-2.5 py-1.5 text-xs text-[var(--text-secondary)]"
                      >
                        用全局默认覆盖此群
                      </button>
                    </div>
                  ) : (
                    <div className="mt-2 flex flex-wrap gap-1.5 text-[10px] text-[var(--text-secondary)]">
                      <Tag>判定：{g.decision?.mode === 'llm' ? 'AI判定' : g.decision?.mode === 'rules_then_llm' ? '规则+AI兜底' : '仅规则'}</Tag>
                      <Tag>规则 {g.decision?.rules?.length || 0} 条</Tag>
                      <Tag>回复：{g.reply?.mode === 'template' ? '模板' : '模型生成'}</Tag>
                      <Tag>时机：{g.timing?.mode === 'delayed' ? `延迟 ${g.timing.delaySeconds}s` : '立即'}</Tag>
                      <Tag>
                        限流 {g.limits?.maxPerHour || 0}/时 · {g.limits?.maxPerDay || 0}/天
                      </Tag>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            <Field label="自己显示名（回环保护；逗号分隔）">
              <input
                value={(settings.global?.selfNames || []).join(',')}
                onChange={(e) =>
                  setGlobal({ selfNames: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })
                }
                className={INPUT}
              />
            </Field>
            <Field label="机器人关键词（回环保护；逗号分隔）">
              <input
                value={(settings.global?.botHints || []).join(',')}
                onChange={(e) =>
                  setGlobal({ botHints: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })
                }
                className={INPUT}
              />
            </Field>
          </div>
        </section>

        {/* ───────── 审计日志 ───────── */}
        <section className={CARD + ' p-4'}>
          <div className="mb-3 flex items-center gap-2">
            <Clock size={15} className="text-[var(--text-secondary)]" />
            <span className="text-sm font-semibold">审计日志</span>
            <span className="ml-auto text-xs text-[var(--text-secondary)]">最近 {status?.audit?.length ?? 0} 条</span>
          </div>
          {status?.audit?.length ? (
            <div className="space-y-2">
              {status.audit.map((a, i) => {
                const s = STATUS_META[a.status] || { label: a.status || '—', tone: 'muted' };
                return (
                  <div key={a.traceId || `${a.ts}-${i}`} className="rounded-xl bg-[var(--bg-tertiary)] px-3 py-2">
                    <div className="flex items-center gap-2 text-xs">
                      <Tag tone={s.tone}>{s.label}</Tag>
                      <span className="truncate font-medium">{a.groupName || a.groupId}</span>
                      <span className="ml-auto shrink-0 text-[10px] text-[var(--text-secondary)]">
                        {fmtTime(a.ts)}
                      </span>
                    </div>
                    {a.sender || a.content ? (
                      <div className="mt-1 truncate text-xs text-[var(--text-secondary)]">
                        {a.sender}：{a.content}
                      </div>
                    ) : null}
                    {a.replyText ? (
                      <div className="mt-1 flex items-start gap-1 text-xs">
                        <Send size={11} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                        <span className="truncate text-[var(--text-primary)]">{a.replyText}</span>
                        {a.replySource ? (
                          <span className="shrink-0 text-[10px] text-[var(--text-secondary)]">
                            ({a.replySource === 'llm' ? '模型' : a.replySource === 'fallback' ? '兜底' : '模板'})
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    {a.error ? (
                      <div className="mt-1 truncate text-[11px] text-red-400">{a.error}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed px-3 py-6 text-center text-xs text-[var(--text-secondary)]">
              还没有记录。命中的消息会写在这里（已回复/跳过/失败）。
            </div>
          )}
        </section>
      </div>

      {dirty ? (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-[color:color-mix(in_srgb,var(--outline-variant)_25%,transparent)] bg-[var(--bg-secondary)]">
          <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 py-2.5">
            <span className="text-xs text-[var(--text-secondary)]">有未保存的修改，保存后才生效</span>
            <button
              onClick={() => save()}
              disabled={busy}
              className="ml-auto flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
            >
              <Save size={13} /> {busy ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      ) : null}

      {toast ? (
        <div className={`fixed left-1/2 z-50 -translate-x-1/2 ${dirty ? 'bottom-20' : 'bottom-5'}`}>
          <div
            className={`rounded-xl px-4 py-2 text-sm shadow-lg ${
              toast.tone === 'err' ? 'bg-red-500 text-white' : 'bg-[var(--accent)] text-white'
            }`}
          >
            {toast.message}
          </div>
        </div>
      ) : null}
    </div>
  );
}
