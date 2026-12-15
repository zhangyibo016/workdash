'use client';

import { useCallback, useEffect, useState } from 'react';
import useSWR from 'swr';
import { Plus, RefreshCw, Search, X, Pause, Play, RotateCcw, MessageSquare, FlaskConical, Brain, Scale, Check, ChevronRight, ChevronDown, FileText, Clock, Database, Gauge, Terminal, Download, Bell } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { fetchJson } from '@/lib/fetcher';
import { cn } from '@/lib/utils';
import { isImeComposing } from '@/lib/ime';

const REFRESH_MS = 8000;

// ─── 流水线四段（技术阶段归组，布局用） ────────────────────────────────────
const STEPS = [
  { key: 'collect', zh: '语料采集', en: ['expand', 'discover', 'crawl', 'score'], icon: Search, hint: '扩词 → 搜索发现 → 爬取正文 → LLM 质检' },
  { key: 'build', zh: '数据集构建', en: ['build'], icon: FlaskConical, hint: '清洗去重，合成样本并切分 train / holdout' },
  { key: 'train', zh: 'LoRA 训练', en: ['train'], icon: Brain, hint: 'CPU 微调，负载/内存超阈值自动暂停让路' },
  { key: 'eval', zh: '评测', en: ['evaluate'], icon: Scale, hint: 'holdout loss 对比基线 + judge 同题 A/B' },
];

const stepIndexOf = (stage) => (stage === 'done' ? STEPS.length : STEPS.findIndex((s) => s.en.includes(stage)));

const STATUS_ZH = {
  queued: '排队中', active: '进行中', paused: '已暂停', failed: '失败',
  done: '已完成', cancelled: '已取消', running: '进行中', crashed: '中断·自动重跑中',
};
const DOC_STATUS_ZH = {
  stored: '待抓取', extracted: '已抽取', passed: '质检通过', dropped: '已丢弃', dup: '重复', error: '抓取失败',
};
const ALARM_ZH = {
  'high-load': '机器负载过高', 'low-memory': '内存不足', 'heartbeat-lost': '训练心跳丢失',
  'loss-diverged': 'loss 发散', 'throughput-collapse': '训练吞吐骤降',
  'machine-stress-pause': '门控暂停让路', 'self-test': '自检',
};

function fmtDate(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('zh-CN', { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtEta(sec) {
  if (!sec) return '';
  return sec >= 3600 ? `预计剩余 ${Math.round(sec / 36) / 100}h` : `预计剩余 ${Math.max(1, Math.round(sec / 60))} 分钟`;
}

// stage → 一行进度描述（列表与详情共用）
function stageLine(t, run) {
  const s = t.stageState || {};
  switch (t.stage) {
    case 'queued': return '排队中（等待机器空闲）';
    case 'expand': return '生成搜索词与种子站点…';
    case 'discover': return `搜索发现页面中 —— 已收录 ${s.discovered || 0} 篇`;
    case 'crawl': return `抓取正文中 —— 已抽取 ${s.crawled || 0} 篇`;
    case 'score': return `LLM 质检中 —— 已评 ${s.scored || 0} 篇`;
    case 'build': return '构建数据集中（清洗 / 去重 / 切分）…';
    case 'train': {
      const ph = run?.progress?.phase;
      if (ph === 'waiting-memory') return '训练中·等待内存（低于门控水位，排队等空闲）';
      if (ph === 'waiting-load' || ph === 'paused-machine') return '训练中·已暂停让路（机器负载过高，空闲后自动继续）';
      if (ph === 'loading') return '加载模型与数据中（CPU 环境约 10 分钟，属正常）';
      if (run?.status === 'done') return '训练完成';
      if (!run) return '训练中 —— 点开查看 step / loss / 预计剩余';
      const st = run?.progress?.step ?? 0;
      const tot = run?.progress?.total_steps;
      const loss = run?.progress?.loss;
      return `训练中 —— ${st}${tot ? `/${tot}` : ''} steps${loss != null ? ` · loss ${Number(loss).toFixed(3)}` : ''}${fmtEta(run?.progress?.eta_s) ? ` · ${fmtEta(run?.progress?.eta_s)}` : ''}`;
    }
    case 'evaluate': return `评测中 —— judge 已对比 ${s.judge_n || 0} 题`;
    case 'done': return '全部完成，模型可上线使用';
    default: return t.stage;
  }
}

function taskPct(t, run) {
  if (t.stage === 'done') return 100;
  if (t.status === 'failed') return 0;
  const si = Math.max(0, stepIndexOf(t.stage));
  const s = t.stageState || {};
  const p = t.params || {};
  let intra = 0.1;
  if (t.stage === 'discover') intra = Math.min(0.9, 0.1 + ((s.discovered || 0) / Math.max(1, p.max_docs || 300)) * 0.8);
  else if (t.stage === 'crawl') intra = Math.min(0.95, (s.crawled || 0) / Math.max(1, s.discovered || 1));
  else if (t.stage === 'score') intra = Math.min(0.95, (s.scored || 0) / Math.max(1, s.crawled || 1));
  else if (t.stage === 'build') intra = 0.5;
  else if (t.stage === 'train') intra = run ? Math.min(0.95, ((run.progress?.step ?? 0) / Math.max(1, run.progress?.total_steps || 32))) : 0.15;
  else if (t.stage === 'evaluate') intra = 0.7;
  return Math.round(((si + intra) / STEPS.length) * 100);
}

// ─── 小可视化（曲线/直方图/胜率环/loss 对比条） ────────────────────────────
function Spark({ points, stroke, label }) {
  if (!points || points.length < 2) return null;
  const ys = points.map((p) => p[1]);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  const W = 150;
  const H = 44;
  const path = points
    .map((p, i) => `${((i / Math.max(1, points.length - 1)) * (W - 6) + 3).toFixed(1)},${(H - 6 - ((p[1] - y0) / Math.max(0.0001, y1 - y0)) * (H - 14)).toFixed(1)}`)
    .join(' ');
  return (
    <div>
      <svg width={W} height={H}>
        <polyline points={path} fill="none" stroke={stroke} strokeWidth="1.5" />
      </svg>
      <div className="text-[10px] text-[var(--text-muted)]">
        {label} <b>{ys[ys.length - 1].toFixed(1)}</b>（峰 {y1.toFixed(1)} / 谷 {y0.toFixed(1)}）
      </div>
    </div>
  );
}

function LossSpark({ points }) {
  if (!points || points.length < 2) return <span className="text-xs text-[var(--text-muted)]">loss 数据点不足（训练早期正常）</span>;
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => Number(p[1]));
  const x0 = xs[0];
  const x1 = xs[xs.length - 1];
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  const W = 260;
  const H = 60;
  const path = points
    .map(([x, y]) => `${(((x - x0) / Math.max(1, x1 - x0)) * (W - 8) + 4).toFixed(1)},${(H - 6 - ((y - y0) / Math.max(0.0001, y1 - y0)) * (H - 12)).toFixed(1)}`)
    .join(' ');
  return (
    <svg width={W} height={H} className="overflow-visible">
      <polyline points={path} fill="none" stroke="var(--accent,#2f6fdd)" strokeWidth="1.5" />
      <text x="4" y="10" fontSize="9" fill="var(--text-muted)">loss {y1.toFixed(2)}</text>
      <text x="4" y={H - 1} fontSize="9" fill="var(--text-muted)">{y0.toFixed(2)}</text>
      <text x={W - 4} y={H - 1} fontSize="9" textAnchor="end" fill="var(--text-muted)">step {x1}</text>
    </svg>
  );
}

function ScoreHist({ docs }) {
  const buckets = Array.from({ length: 11 }, () => 0);
  for (const d of docs || []) {
    if (d.qualityScore != null) buckets[Math.min(10, Math.max(0, Math.round(d.qualityScore)))] += 1;
  }
  const max = Math.max(1, ...buckets);
  const W = 320;
  const H = 56;
  const bw = W / 11;
  return (
    <div className="flex flex-wrap items-end gap-4">
      <svg width={W} height={H + 14}>
        {buckets.map((n, i) => {
          const h = Math.round((n / max) * H);
          return (
            <g key={i}>
              <rect x={i * bw + 2} y={H - h} width={bw - 4} height={h} rx="2"
                fill={i >= 8 ? '#16a34a' : i >= 6 ? '#e8a33d' : '#ef4444'} opacity={n ? 0.85 : 0.15} />
              <text x={i * bw + bw / 2} y={H + 11} fontSize="8" textAnchor="middle" fill="var(--text-muted)">{i}分</text>
              {n ? <text x={i * bw + bw / 2} y={H - h - 2} fontSize="8" textAnchor="middle" fill="var(--text-muted)">{n}</text> : null}
            </g>
          );
        })}
      </svg>
      <div className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        语料质检评分分布（LLM 0–10）<br />红=低于阈值丢弃 · 绿=优质
      </div>
    </div>
  );
}

function WinRateRing({ winRate, n }) {
  if (winRate == null || !n) return <div className="flex h-12 w-12 items-center justify-center rounded-full border-2 border-dashed border-[var(--outline,#bbb)]/50 text-center text-[9px] leading-tight text-[var(--text-muted)]">未评测</div>;
  const r = 20;
  const c = 2 * Math.PI * r;
  return (
    <svg width="48" height="48" viewBox="0 0 48 48">
      <circle cx="24" cy="24" r={r} fill="none" stroke="var(--outline,#ddd)" strokeWidth="5" />
      <circle cx="24" cy="24" r={r} fill="none" stroke={winRate >= 50 ? '#16a34a' : winRate > 0 ? '#e8a33d' : '#9ca3af'} strokeWidth="5"
        strokeDasharray={`${(winRate / 100) * c} ${c}`} strokeLinecap="round" transform="rotate(-90 24 24)" />
      <text x="24" y="22" fontSize="11" fontWeight="bold" textAnchor="middle" fill="var(--text-primary)">{winRate}%</text>
      <text x="24" y="32" fontSize="7" textAnchor="middle" fill="var(--text-muted)">n={n}</text>
    </svg>
  );
}

function LossBars({ evalResult }) {
  const h = evalResult?.holdout_loss;
  const b = evalResult?.base_loss;
  if (h == null || b == null) return null;
  const max = Math.max(h, b) * 1.15;
  const better = h < b;
  return (
    <div className="flex w-44 flex-col gap-1 text-[10px]">
      <div className="flex items-center gap-1">
        <span className="w-16 shrink-0 text-[var(--text-muted)]">微调后</span>
        <div className="h-2.5 flex-1 rounded-full bg-[var(--surface-container-high)]"><div className="h-full rounded-full" style={{ width: `${(h / max) * 100}%`, background: better ? '#16a34a' : '#e8a33d' }} /></div>
        <b className="tabular-nums">{h.toFixed(2)}</b>
      </div>
      <div className="flex items-center gap-1">
        <span className="w-16 shrink-0 text-[var(--text-muted)]">基线</span>
        <div className="h-2.5 flex-1 rounded-full bg-[var(--surface-container-high)]"><div className="h-full rounded-full bg-[var(--outline,#bbb)]" style={{ width: `${(b / max) * 100}%` }} /></div>
        <span className="tabular-nums">{b.toFixed(2)}</span>
      </div>
      <div className={better ? 'text-emerald-600' : 'text-amber-600'}>{better ? `▼ holdout loss 较基线低 ${(((b - h) / b) * 100).toFixed(0)}%` : '▲ 未见下降'}（同一 holdout，越低越好）</div>
    </div>
  );
}

// 资源监视器（训练段展开区与 Run 弹窗共用）
function ResourceMonitor({ runId }) {
  const m = useSWR(runId ? `/api/ft/metrics?run_id=${runId}` : null, fetchJson, { refreshInterval: 5000 });
  const series = m.data?.series || [];
  const alarms = (m.data?.alarms || []).filter((a) => String(a.runId) === String(runId)).slice(0, 6);
  if (!series.length) {
    return <div className="text-xs text-[var(--text-muted)]">暂无资源采样（训练开跑后每 10s 记录一点）</div>;
  }
  const last = series[series.length - 1];
  const mk = (key) => series.map((p, i) => [i, Number(p[key] ?? 0)]);
  return (
    <div className="flex flex-col gap-2 rounded border border-[var(--border)] p-3">
      <div className="text-xs font-semibold">
        资源监视 <span className="font-normal text-[var(--text-muted)]">· {series.length} 采样点 · 最近 {last.t}：整机负载 {last.load_ratio}×核 / 空闲内存 {last.mem_free_mb}MB / 训练进程 {last.cpu_pct}% CPU · {last.mem_rss_mb}MB RSS</span>
      </div>
      <div className="flex flex-wrap gap-3">
        <Spark points={mk('load_ratio')} stroke="#e8a33d" label="整机负载×" />
        <Spark points={mk('cpu_pct')} stroke="#2f6fdd" label="训练CPU%" />
        <Spark points={mk('mem_rss_mb')} stroke="#8b5cf6" label="训练RSS MB" />
        <Spark points={mk('mem_free_mb')} stroke="#16a34a" label="空闲内存MB" />
      </div>
      {alarms.length ? (
        <ul className="flex flex-col gap-1">
          {alarms.map((a) => (
            <li key={a.id} className={cn('text-xs', a.level === 'critical' ? 'text-red-600' : 'text-amber-600')}>
              {a.at} · {ALARM_ZH[a.kind] || a.kind}：{a.message}
            </li>
          ))}
        </ul>
      ) : (
        <div className="text-xs text-emerald-600">无异常报警 ✓（过载/内存不足/心跳丢失/loss 发散会自动报警）</div>
      )}
    </div>
  );
}

// 任务级报警条（无 run 时）
function AlarmStrip({ taskId }) {
  const m = useSWR(taskId ? '/api/ft/metrics' : null, fetchJson, { refreshInterval: 10000 });
  const alarms = (m.data?.alarms || []).filter((a) => String(a.taskId) === String(taskId)).slice(0, 5);
  if (!alarms.length) return null;
  return (
    <ul className="flex flex-col gap-1 rounded border border-red-300/40 bg-red-400/5 p-2">
      {alarms.map((a) => (
        <li key={a.id} className={cn('text-xs', a.level === 'critical' ? 'text-red-600' : 'text-amber-600')}>
          {a.at} · {ALARM_ZH[a.kind] || a.kind}：{a.message}
        </li>
      ))}
    </ul>
  );
}

// ─── 新建任务：模板 + 档位 + 高级参数 ──────────────────────────────────────
const PRESETS = [
  { icon: '📢', name: '校园通知', topic: '学校通知文案（简洁规范的中文通知，含时间/地点/要求）', gear: 'standard' },
  { icon: '🏫', name: '家校沟通', topic: '幼儿园家校沟通通知（亲切简洁的中文，含活动/缴费/安全）', gear: 'standard' },
  { icon: '🏛️', name: '公文写作', topic: '机关公文通知与通报文案（规范公文格式与用语）', gear: 'deep' },
  { icon: '💼', name: '职场文书', topic: '工作周报文案（结构化中文汇报，含进展/数据/下周计划）', gear: 'standard' },
  { icon: '🛒', name: '营销文案', topic: '新媒体活动营销文案（活泼口语化，含钩子与行动号召）', gear: 'quick' },
];
const GEARS = [
  { key: 'quick', icon: '🚀', name: '快速试跑', time: '约 1 小时', desc: '135M · 仅验证流程（中文生成质量有限）',
    params: { base_model: 'SmolLM2-135M-Instruct', target_samples: 20, quality_min: 6, epochs: 2, max_docs: 50 } },
  { key: 'standard', icon: '⚖️', name: '标准', time: '约 3–6 小时', desc: '0.5B · 中文可用，日常推荐',
    params: { base_model: 'Qwen2.5-0.5B-Instruct', target_samples: 80, quality_min: 7, epochs: 3, max_docs: 150 } },
  { key: 'deep', icon: '🌙', name: '深度', time: '过夜', desc: '0.5B · 150 样本 · 语料 300 篇',
    params: { base_model: 'Qwen2.5-0.5B-Instruct', target_samples: 150, quality_min: 7, epochs: 3, max_docs: 300 } },
];
const BASE_OPTIONS = [
  { id: 'SmolLM2-135M-Instruct', note: '玩具级 · 只够验证流水线，中文生成质量有限' },
  { id: 'Qwen2.5-0.5B-Instruct', note: '推荐 · 中文能力可用，约 3–6 小时' },
  { id: 'Qwen2.5-1.5B-Instruct', note: '大件 · 质量更好（需先加 swap，2–3 天）' },
];

// ─── 主组件 ────────────────────────────────────────────────────────────────
export default function FtClient() {
  const [tab, setTab] = useState('home'); // home | models | pro
  const [proMode, setProMode] = useState(false);
  useEffect(() => {
    try { setProMode(localStorage.getItem('ft_pro') === '1'); } catch { /* ignore */ }
  }, []);
  const togglePro = () => {
    setProMode((v) => {
      const nv = !v;
      try { localStorage.setItem('ft_pro', nv ? '1' : '0'); } catch { /* ignore */ }
      if (!nv) setTab((t) => (t === 'pro' ? 'home' : t));
      return nv;
    });
  };
  const [createOpen, setCreateOpen] = useState(false);
  const [detailId, setDetailId] = useState(null);
  const [docId, setDocId] = useState(null);
  const [datasetId, setDatasetId] = useState(null);
  const [runId, setRunId] = useState(null);
  const [openStep, setOpenStep] = useState(null);
  const [showLogs, setShowLogs] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [form, setForm] = useState({
    topic: '', mode: 'sft', gear: 'standard',
    base_model: 'SmolLM2-135M-Instruct', target_samples: 80, quality_min: 7, epochs: 3, max_docs: 150,
    lr: 0.0002, lora_r: 16, max_len: 512, depth: 1, eval_ratio: 10, judge_n: 15, llm_cap: 0,
    auto_train: true, auto_serve: true, seed_urls: '', showAdv: false,
  });

  const summary = useSWR('/api/ft/summary', fetchJson, { refreshInterval: REFRESH_MS });
  const tasks = useSWR(tab === 'home' ? '/api/ft/tasks' : null, fetchJson, { refreshInterval: REFRESH_MS });
  const detail = useSWR(detailId ? `/api/ft/tasks/${detailId}` : null, fetchJson, { refreshInterval: 5000 });
  const detailRun = useSWR(detail.data?.task?.runId ? `/api/ft/runs/${detail.data.task.runId}` : null, fetchJson, { refreshInterval: 5000 });
  const stepDocs = useSWR(detailId && openStep === 'collect' ? `/api/ft/docs?task_id=${detailId}&limit=200` : null, fetchJson);
  const docOne = useSWR(docId ? `/api/ft/docs?id=${docId}` : null, fetchJson);
  const dsOne = useSWR(datasetId ? `/api/ft/datasets?id=${datasetId}` : null, fetchJson);
  const runOne = useSWR(runId ? `/api/ft/runs/${runId}` : null, fetchJson, { refreshInterval: 5000 });
  const models = useSWR(tab === 'models' ? '/api/ft/models' : null, fetchJson, { refreshInterval: REFRESH_MS });

  const act = useCallback(async (id, action) => {
    setBusy(true);
    try {
      await fetchJson(`/api/ft/tasks/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
      tasks.mutate();
      if (detailId === id) detail.mutate();
    } catch (e) {
      setNotice(`操作失败: ${e.message}`);
    } finally {
      setBusy(false);
    }
  }, [tasks, detail, detailId]);

  const create = useCallback(async () => {
    if (form.topic.trim().length < 2) { setNotice('请填写目标「类」描述'); return; }
    setBusy(true);
    try {
      await fetchJson('/api/ft/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: form.topic.trim(),
          mode: form.mode,
          params: {
            target_samples: Number(form.target_samples) || 80,
            quality_min: Math.min(10, Math.max(0, Number(form.quality_min) || 0)),
            base_model: form.base_model,
            epochs: Number(form.epochs) || 3,
            max_docs: Number(form.max_docs) || 150,
            lr: Number(form.lr) || 0.0002,
            lora_r: Number(form.lora_r) || 16,
            max_len: Number(form.max_len) || 512,
            depth: Number(form.depth) || 1,
            eval_ratio: (Number(form.eval_ratio) || 10) / 100,
            judge_n: Number(form.judge_n) || 15,
            llm_cap: Number(form.llm_cap) || 0,
            auto_train: form.auto_train,
            auto_serve: form.auto_serve,
            seed_urls: form.seed_urls.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean),
          },
        }),
      });
      setCreateOpen(false);
      setForm((f) => ({ ...f, topic: '', seed_urls: '' }));
      setTab('home');
      tasks.mutate();
    } catch (e) {
      setNotice(`创建失败: ${e.message}`);
    } finally {
      setBusy(false);
    }
  }, [form, tasks]);

  const modelAction = useCallback(async (modelId, action) => {
    setBusy(true);
    try {
      await fetchJson('/api/ft/models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model_id: modelId, action }) });
      models.mutate();
    } catch (e) {
      setNotice(`失败: ${e.message}`);
    } finally {
      setBusy(false);
    }
  }, [models]);

  // Playground
  const [pgMsgs, setPgMsgs] = useState([]);
  const [pgInput, setPgInput] = useState('');
  const [pgBusy, setPgBusy] = useState(false);
  const askServe = useCallback(async (which) => {
    const q = pgInput.trim();
    if (!q || pgBusy) return;
    setPgBusy(true);
    setPgMsgs((m) => [...m, { role: 'user', content: q }]);
    setPgInput('');
    try {
      const r = await fetchJson('/api/ft/playground', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: q }], model: which }),
      });
      setPgMsgs((m) => [...m, { role: 'assistant', which: which === 'fine-tuned' ? '微调模型' : '参考模型', content: r.reply || r.error || '（空）' }]);
    } catch (e) {
      setPgMsgs((m) => [...m, { role: 'assistant', which, content: `失败：${e.message}` }]);
    } finally {
      setPgBusy(false);
    }
  }, [pgInput, pgBusy]);

  const machine = summary.data?.machine;
  const machineZh = machine?.level === 'stress' ? '负载过高 · 训练让路中' : machine?.level === 'busy' ? '负载偏高 · 训练已降速' : '负载正常 · 全速运行';
  const taskRows = tasks.data?.tasks || [];
  const inFlight = taskRows.filter((t) => ['active', 'queued', 'paused'].includes(t.status));
  const running = taskRows.filter((t) => t.status === 'active');
  const finished = taskRows.filter((t) => t.status !== 'active');
  const servingModel = summary.data?.servingModel || null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-4 md:p-6">
      {/* ── 顶栏 ── */}
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-bold text-[var(--text-primary)]">微调训练场</h1>
        <span className="text-xs text-[var(--text-muted)]">语料采集 → 数据集构建 → LoRA 训练 → 评测上线（全自动，机器忙时自动让路）</span>
        <div className="flex-1" />
        {machine ? (
          <span title={`整机 load1 ${machine.load1}（${(machine.load_ratio * 100).toFixed(0)}% 水位）· 空闲内存 ${machine.mem_free_mb}MB / 共 ${machine.mem_total_mb}MB`}
            className={cn('rounded-full px-2.5 py-1 text-[11px]',
              machine.level === 'stress' ? 'bg-red-500/10 text-red-600' : machine.level === 'busy' ? 'bg-amber-500/10 text-amber-600' : 'bg-emerald-500/10 text-emerald-600')}>
            {machine.level === 'stress' ? '🔴' : machine.level === 'busy' ? '🟡' : '🟢'} {machineZh}
          </span>
        ) : null}
        <Button variant="ghost" size="sm" onClick={() => { tasks.mutate(); summary.mutate(); }}><RefreshCw size={14} /></Button>
        <Button size="sm" onClick={() => setCreateOpen(true)}><Plus size={14} className="mr-1" />新建训练任务</Button>
        <button onClick={togglePro} title="专业模式：实时明细监控与在线参数控制"
          className={cn('rounded-full border px-2.5 py-1 text-[11px]', proMode ? 'border-[var(--accent,#2f6fdd)] bg-blue-500/10 font-semibold text-[var(--accent,#2f6fdd)]' : 'border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text-secondary)]')}>
          专业模式
        </button>
      </header>

      {notice ? <div className="rounded bg-amber-400/10 px-3 py-2 text-xs text-amber-600">{notice}</div> : null}

      <nav className="flex gap-1 border-b border-[var(--border)]">
        {[['home', '工作台'], ['models', '模型仓库'], ...(proMode ? [['pro', '专业控制台']] : [])].map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)}
            className={cn('px-3 py-1.5 text-sm', tab === k ? 'border-b-2 border-[var(--accent,#2f6fdd)] font-semibold text-[var(--text-primary)]' : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]')}>
            {label}{k === 'home' && running.length ? `（${running.length} 个运行中）` : ''}
          </button>
        ))}
      </nav>

      {/* ════ 工作台 ════ */}
      {tab === 'home' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pb-4">
          {/* 在线模型横幅 */}
          {servingModel ? (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/5 px-4 py-3">
              <Check size={16} className="text-emerald-600" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-[var(--text-primary)]">当前在线模型：「{servingModel.topic || servingModel.name}」<span className="ml-2 text-[11px] font-normal text-[var(--text-muted)]">{servingModel.baseModel}</span></div>
                <div className="text-[11px] text-[var(--text-muted)]">OpenAI 兼容端点 http://127.0.0.1:3010/v1 · Playground 在「模型仓库」</div>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setTab('models')}>前往使用 →</Button>
            </div>
          ) : null}

          {/* 首次引导 */}
          {!taskRows.length && !tasks.isLoading ? (
            <div className="rounded-xl border border-dashed border-[var(--border)] p-6">
              <div className="mb-4 text-sm font-semibold">流程：定义一个「类」→ 全自动流水线 → 产出可下载/可上线的微调模型</div>
              <div className="grid gap-3 text-xs md:grid-cols-3">
                <div className="rounded-lg bg-[var(--surface-container-low)] p-3"><div className="mb-1 text-base">① 定义「类」</div>一句话描述目标文体（如「学校放假通知文案」），选速度档位；全部参数可在高级设置覆盖</div>
                <div className="rounded-lg bg-[var(--surface-container-low)] p-3"><div className="mb-1 text-base">② 全自动流水线</div>搜索发现 → 爬取 → LLM 质检 → 数据集 → LoRA 训练 → holdout/judge 评测；机器负载或内存超阈值时自动降速、暂停让路</div>
                <div className="rounded-lg bg-[var(--surface-container-low)] p-3"><div className="mb-1 text-base">③ 产出</div>模型仓库可 Playground 对比试用、上线为 OpenAI 端点、下载 adapter.zip / 合并导出全模型</div>
              </div>
              <div className="mt-4"><Button onClick={() => setCreateOpen(true)}><Plus size={14} className="mr-1" />新建训练任务</Button></div>
            </div>
          ) : null}

          {/* 运行中的任务 */}
          {inFlight.length ? (
            <section className="flex flex-col gap-2">
              <div className="text-xs font-semibold text-[var(--text-muted)]">运行中</div>
              {inFlight.map((t) => {
                const si = stepIndexOf(t.stage);
                const step = STEPS[Math.min(si, STEPS.length - 1)];
                const pct = taskPct(t);
                const Icon = step?.icon || Clock;
                return (
                  <button key={t.id} onClick={() => setDetailId(t.id)}
                    className="rounded-xl border border-[var(--border)] bg-[var(--surface-container-low)] px-4 py-3 text-left hover:bg-[var(--surface-container)]">
                    <div className="flex flex-wrap items-center gap-2">
                      <Icon size={15} className={t.status === 'active' ? 'animate-pulse text-[var(--accent,#2f6fdd)]' : 'text-[var(--text-muted)]'} />
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--text-primary)]">「{t.topic}」</span>
                      <span className={cn('rounded px-1.5 py-0.5 text-[10px]',
                        t.status === 'paused' ? 'bg-amber-500/10 text-amber-600' : t.status === 'failed' ? 'bg-red-500/10 text-red-500' : 'bg-blue-500/10 text-blue-500')}>
                        {STATUS_ZH[t.status] || t.status}
                      </span>
                    </div>
                    <div className="mt-1.5 text-xs text-[var(--text-secondary)]">
                      {t.status === 'active' && step ? `阶段 ${si + 1}/4 · ${step.zh} —— ` : ''}{stageLine(t)}
                    </div>
                    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--surface-container-high)]">
                      <div className={cn('h-full rounded-full transition-all', t.status === 'failed' ? 'bg-red-400' : 'bg-[var(--accent,#2f6fdd)]')} style={{ width: `${pct}%` }} />
                    </div>
                    {t.error ? <div className="mt-1 truncate text-[11px] text-red-500">{t.error}</div> : null}
                  </button>
                );
              })}
            </section>
          ) : null}

          {/* 历史任务 */}
          {finished.length ? (
            <section className="flex flex-col gap-2">
              <div className="text-xs font-semibold text-[var(--text-muted)]">历史任务（点开查看执行详情与产物）</div>
              {finished.map((t) => (
                <button key={t.id} onClick={() => setDetailId(t.id)}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-container-low)] px-4 py-2.5 text-left text-sm hover:bg-[var(--surface-container)]">
                  <span className={cn('h-1.5 w-1.5 rounded-full', t.status === 'done' ? 'bg-emerald-500' : 'bg-[var(--outline,#bbb)]')} />
                  <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">「{t.topic}」</span>
                  <span className="text-[11px] text-[var(--text-muted)]">语料 {t.allDocs} · 通过 {t.passedDocs} · 样本 {t.sampleCount} · {t.params?.base_model}</span>
                  <span className={cn('rounded px-1.5 py-0.5 text-[10px]',
                    t.status === 'done' ? 'bg-emerald-500/10 text-emerald-600' : t.status === 'failed' ? 'bg-red-500/10 text-red-500' : 'bg-[var(--surface-container-high)] text-[var(--text-muted)]')}>
                    {STATUS_ZH[t.status] || t.status}
                  </span>
                  <span className="text-[11px] text-[var(--text-muted)]">{fmtDate(t.createdAt)}</span>
                </button>
              ))}
            </section>
          ) : null}
        </div>
      ) : null}

      {/* ════ 模型仓库 ════ */}
      {tab === 'models' ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pb-4">
          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
            {models.data?.serve
              ? <span className="text-emerald-600">✓ 推理服务在线：当前模型 {models.data.serve.id}</span>
              : <span>推理服务空闲（点模型「上线服务」加载）</span>}
            <span>· OpenAI 兼容端点 http://127.0.0.1:3010/v1（可接入任意工具）</span>
          </div>

          {(models.data?.models || []).map((m) => (
            <div key={m.id} className="flex flex-wrap items-center gap-4 rounded-xl border border-[var(--border)] bg-[var(--surface-container-low)] px-4 py-3">
              <WinRateRing winRate={m.judge?.win_rate} n={m.judge?.n} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-[var(--text-primary)]">
                  「{m.topic || m.name}」{m.serving ? <span className="ml-2 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-normal text-emerald-600">在线</span> : null}
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  {m.name} · base {m.baseModel} · run#{m.runId}
                  {m.evalResult?.suspect_data ? <span className="ml-2 text-amber-600">⚠ canary 报警：训练数据质量可疑</span> : null}
                </div>
                <div className="mt-1 text-xs text-[var(--text-secondary)]">
                  评测：{m.evalResult?.holdout_loss != null && m.evalResult?.base_loss != null
                    ? (m.evalResult.holdout_loss < m.evalResult.base_loss
                      ? `holdout loss ${m.evalResult.base_loss.toFixed(2)} → ${m.evalResult.holdout_loss.toFixed(2)}（降 ${(((m.evalResult.base_loss - m.evalResult.holdout_loss) / m.evalResult.base_loss) * 100).toFixed(0)}%）`
                      : `holdout loss ${m.evalResult.holdout_loss.toFixed(2)}，较基线 ${m.evalResult.base_loss.toFixed(2)} 未降`)
                    : '未出 holdout 成绩'}
                  {m.judge?.n ? ` · judge 胜率 ${m.judge.win_rate}%（n=${m.judge.n}）` : ''}
                </div>
              </div>
              <LossBars evalResult={m.evalResult} />
              <div className="flex flex-wrap items-center gap-1.5">
                {m.files?.adapter
                  ? <a href={`/api/ft/models/file?model_id=${m.id}&type=adapter`} className="rounded-md border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-container)]">⬇ adapter.zip</a>
                  : null}
                {m.files?.merged
                  ? <a href={`/api/ft/models/file?model_id=${m.id}&type=merged`} className="rounded-md border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-container)]">⬇ merged.zip</a>
                  : m.mergeRequested && ['waiting-machine', 'merging'].includes(m.mergedStatus)
                    ? <span className="px-1 text-[10px] text-[var(--text-muted)]">{m.mergedStatus === 'merging' ? '合并导出中…' : '排队合并中（等待机器空闲）'}</span>
                    : m.mergedStatus === 'failed'
                      ? <Button size="sm" variant="ghost" onClick={() => modelAction(m.id, 'merge')}>合并失败·重试</Button>
                      : <Button size="sm" variant="ghost" onClick={() => modelAction(m.id, 'merge')}>合并导出全模型</Button>}
                {m.serving
                  ? <Button size="sm" variant="ghost" onClick={() => modelAction(m.id, 'unserve')}>下线服务</Button>
                  : <Button size="sm" onClick={() => modelAction(m.id, 'serve')}>上线服务</Button>}
              </div>
            </div>
          ))}
          {!models.data?.models?.length && !models.isLoading ? (
            <div className="rounded-lg border border-dashed border-[var(--border)] p-6 text-center text-sm text-[var(--text-muted)]">
              暂无产出模型。训练完成（done）后模型会出现在这里。
            </div>
          ) : null}

          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-container-low)] p-3">
            <div className="mb-2 flex items-center gap-2 text-sm font-semibold"><MessageSquare size={14} /> Playground：微调模型 vs 参考模型 同题对比</div>
            <div className="mb-2 flex max-h-72 flex-col gap-1.5 overflow-y-auto">
              {pgMsgs.map((m, i) => (
                <div key={i} className={cn('rounded px-3 py-1.5 text-[13px] whitespace-pre-wrap', m.role === 'user' ? 'ml-16 bg-[var(--surface-container-high)]' : 'mr-16 border border-[var(--border)] bg-[var(--surface-container-lowest,#fff)]')}>
                  {m.which ? <span className="mr-1 text-[10px] text-[var(--text-muted)]">[{m.which}]</span> : null}
                  {m.content}
                </div>
              ))}
              {!pgMsgs.length ? <div className="py-3 text-center text-xs text-[var(--text-muted)]">输入问题双路对比（需先「上线服务」一个模型；本机 CPU 推理较慢）</div> : null}
            </div>
            <div className="flex gap-2">
              <Input value={pgInput} onChange={(e) => setPgInput(e.target.value)} placeholder={pgBusy ? '生成中…' : '例如：写一条明天放暑假的班级通知'} onKeyDown={(e) => e.key === 'Enter' && !isImeComposing(e) && (askServe('fine-tuned'), askServe('reference'))} />
              <Button size="sm" disabled={pgBusy} onClick={() => { askServe('fine-tuned'); askServe('reference'); }}>双路对比</Button>
            </div>
          </div>
        </div>
      ) : null}

      {/* ════ 专业控制台 ════ */}
      {tab === 'pro' && proMode ? (
        <ProConsole onPreviewDoc={setDocId} />
      ) : null}

      {/* ── 新建任务 ── */}
      <Dialog open={createOpen} onClose={() => setCreateOpen(false)} title="新建训练任务" size="lg" className="max-w-2xl">
        <div className="flex flex-col gap-4">
          <div>
            <div className="mb-1.5 text-xs text-[var(--text-muted)]">① 场景模板（可选，点击预填描述与档位）</div>
            <div className="flex flex-wrap gap-2">
              {PRESETS.map((p) => (
                <button key={p.name} onClick={() => setForm((f) => ({ ...f, topic: p.topic, gear: p.gear, ...GEARS.find((g) => g.key === p.gear).params }))}
                  className={cn('rounded-lg border px-3 py-2 text-xs transition-colors hover:bg-[var(--surface-container)]',
                    form.topic === p.topic ? 'border-[var(--accent,#2f6fdd)] bg-blue-500/5 font-semibold text-[var(--accent,#2f6fdd)]' : 'border-[var(--border)] text-[var(--text-secondary)]')}>
                  {p.icon} {p.name}
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1.5 text-xs text-[var(--text-muted)]">② 目标「类」描述（必填，决定扩词与质检方向）</div>
            <Textarea rows={2} value={form.topic} onChange={(e) => setForm({ ...form, topic: e.target.value })} placeholder="例：幼儿园家校通知文书（亲切简洁的中文，含活动/缴费/安全三类）" className="font-sans" />
          </div>
          <div>
            <div className="mb-1.5 text-xs text-[var(--text-muted)]">③ 速度档位（打包 base_model / 样本量 / 语料量；机器忙时实际耗时自动拉长）</div>
            <div className="grid grid-cols-3 gap-2">
              {GEARS.map((g) => (
                <button key={g.key} onClick={() => setForm((f) => ({ ...f, gear: g.key, ...g.params }))}
                  className={cn('flex flex-col items-start gap-0.5 rounded-lg border p-3 text-left transition-colors hover:bg-[var(--surface-container)]',
                    form.gear === g.key ? 'border-[var(--accent,#2f6fdd)] bg-blue-500/5' : 'border-[var(--border)]')}>
                  <span className="text-sm font-semibold">{g.icon} {g.name}</span>
                  <span className={cn('text-[11px]', form.gear === g.key ? 'text-[var(--accent,#2f6fdd)]' : 'text-[var(--text-muted)]')}>{g.time}</span>
                  <span className="text-[10px] text-[var(--text-muted)]">{g.desc}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border)]">
            <button onClick={() => setForm((f) => ({ ...f, showAdv: !f.showAdv }))} className="flex w-full items-center gap-1.5 px-3 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-container)]">
              <ChevronRight size={12} className={cn('transition-transform', form.showAdv ? 'rotate-90' : '')} />
              ④ 高级参数（覆盖档位默认值）
              <span className="ml-auto text-[10px] text-[var(--text-muted)]">不动也可运行</span>
            </button>
            {form.showAdv ? (
              <div className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-[var(--border)] p-3 text-sm md:grid-cols-3">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">训练方式 mode</label>
                  <select value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value })} className="w-full rounded border border-[var(--border)] bg-transparent px-2 py-1.5 text-[var(--text-primary)]">
                    <option value="sft">SFT 学文体（推荐）</option>
                    <option value="cpt">CPT 灌知识</option>
                    <option value="hybrid">混合</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">基座模型 base_model</label>
                  <select value={form.base_model} onChange={(e) => setForm({ ...form, base_model: e.target.value })} className="w-full rounded border border-[var(--border)] bg-transparent px-2 py-1.5 text-[var(--text-primary)]">
                    {BASE_OPTIONS.map((b) => <option key={b.id} value={b.id}>{b.id} — {b.note}</option>)}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">训练轮数 epochs</label>
                  <Input type="number" min="1" max="10" value={form.epochs} onChange={(e) => setForm({ ...form, epochs: e.target.value })} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">样本目标 target_samples</label>
                  <Input type="number" value={form.target_samples} onChange={(e) => setForm({ ...form, target_samples: e.target.value })} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">质检阈值 quality_min（0–10）</label>
                  <Input type="number" min="0" max="10" value={form.quality_min} onChange={(e) => setForm({ ...form, quality_min: e.target.value })} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">语料上限 max_docs（篇）</label>
                  <Input type="number" min="10" max="1000" value={form.max_docs} onChange={(e) => setForm({ ...form, max_docs: e.target.value })} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">采集深度 depth</label>
                  <select value={form.depth} onChange={(e) => setForm({ ...form, depth: e.target.value })} className="w-full rounded border border-[var(--border)] bg-transparent px-2 py-1.5 text-[var(--text-primary)]">
                    <option value="1">1 稳妥（只抓首页文章）</option>
                    <option value="2">2 常规（栏目翻页）</option>
                    <option value="3">3 激进（更深，易触反爬）</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">序列长度 max_len</label>
                  <select value={form.max_len} onChange={(e) => setForm({ ...form, max_len: e.target.value })} className="w-full rounded border border-[var(--border)] bg-transparent px-2 py-1.5 text-[var(--text-primary)]">
                    {[128, 256, 512, 1024].map((v) => <option key={v} value={v}>{v}{v === 512 ? '（默认）' : v < 512 ? '（快，截断长文）' : '（慢，内存占用高）'}</option>)}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">学习率 lr</label>
                  <Input type="number" step="0.00005" value={form.lr} onChange={(e) => setForm({ ...form, lr: e.target.value })} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">LoRA rank lora_r</label>
                  <Input type="number" min="4" max="64" value={form.lora_r} onChange={(e) => setForm({ ...form, lora_r: e.target.value })} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">holdout 占比（%）</label>
                  <Input type="number" min="5" max="50" value={form.eval_ratio} onChange={(e) => setForm({ ...form, eval_ratio: e.target.value })} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">judge 题数（3–30）</label>
                  <Input type="number" min="3" max="30" value={form.judge_n} onChange={(e) => setForm({ ...form, judge_n: e.target.value })} />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">LLM 调用预算（0=默认 1500）</label>
                  <Input type="number" min="0" value={form.llm_cap} onChange={(e) => setForm({ ...form, llm_cap: e.target.value })} />
                </div>
                <div className="col-span-2 md:col-span-3">
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">种子站点 seed_urls（可选，每行一个）</label>
                  <Textarea rows={2} value={form.seed_urls} onChange={(e) => setForm({ ...form, seed_urls: e.target.value })} placeholder="https://example.com" className="font-mono text-xs" />
                </div>
                <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                  <input type="checkbox" checked={form.auto_train} onChange={(e) => setForm({ ...form, auto_train: e.target.checked })} />
                  数据集就绪后自动开训
                </label>
                <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                  <input type="checkbox" checked={form.auto_serve} onChange={(e) => setForm({ ...form, auto_serve: e.target.checked })} />
                  评测通过后自动上线
                </label>
              </div>
            ) : null}
          </div>
          <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
            创建后全自动：采集 → 质检 → 数据集 → 训练 → 评测 →（可选）自动上线。门控：load ≥1.0×核降速、≥1.5×核暂停、空闲内存 &lt;1800MB 不开训/等待；异常经 Web Push 报警，心跳丢失自动断点续训。
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>取消</Button>
            <Button onClick={create} disabled={busy}>{busy ? '创建中…' : '创建任务'}</Button>
          </div>
        </div>
      </Dialog>

      {/* ── 任务详情：四阶段时间线 ── */}
      <Dialog open={!!detailId} onClose={() => { setDetailId(null); setOpenStep(null); setShowLogs(false); }}
        title={detail.data?.task ? `任务 #${detail.data.task.id} 「${detail.data.task.topic}」` : '任务详情'} size="lg" className="max-w-3xl">
        {detail.data?.task ? (
          <div className="flex flex-col gap-3 text-sm">
            {/* 状态头 + 参数快照 */}
            <div className="flex flex-wrap items-center gap-2">
              <span className={cn('rounded-full px-2.5 py-1 text-xs',
                detail.data.task.status === 'done' ? 'bg-emerald-500/10 text-emerald-600'
                  : detail.data.task.status === 'failed' ? 'bg-red-500/10 text-red-500'
                  : detail.data.task.status === 'active' ? 'bg-blue-500/10 text-blue-500' : 'bg-[var(--surface-container-high)] text-[var(--text-muted)]')}>
                {STATUS_ZH[detail.data.task.status] || detail.data.task.status}
              </span>
              <span className="text-[11px] text-[var(--text-muted)]">创建于 {fmtDate(detail.data.task.createdAt)} · {detail.data.task.mode?.toUpperCase()}</span>
              <div className="flex-1" />
              {detail.data.task.status === 'active' ? <Button size="sm" variant="ghost" onClick={() => act(detail.data.task.id, 'pause')}><Pause size={12} /> 暂停</Button> : null}
              {['paused', 'failed'].includes(detail.data.task.status) ? <Button size="sm" variant="ghost" onClick={() => act(detail.data.task.id, 'resume')}><Play size={12} /> 继续</Button> : null}
              {detail.data.task.status === 'failed' ? <Button size="sm" variant="ghost" onClick={() => act(detail.data.task.id, 'retry')}><RotateCcw size={12} /> 重试</Button> : null}
              {detail.data.task.status === 'failed' ? <Button size="sm" variant="ghost" title="清空发现状态，重新扩词换一批来源搜索" onClick={() => act(detail.data.task.id, 'rediscover')}>重搜</Button> : null}
              {['active', 'paused'].includes(detail.data.task.status) ? <Button size="sm" variant="ghost" onClick={() => act(detail.data.task.id, 'cancel')}><X size={12} /> 取消</Button> : null}
            </div>
            <div className="flex flex-wrap gap-1 text-[10px] text-[var(--text-muted)]">
              {['base_model', 'target_samples', 'quality_min', 'epochs', 'max_docs', 'judge_n'].map((k) => (
                <span key={k} className="rounded bg-[var(--surface-container-high)] px-1.5 py-0.5 font-mono">{k}={detail.data.task.params?.[k] ?? '—'}</span>
              ))}
            </div>
            {detail.data.task.error ? <div className="rounded bg-red-500/5 px-3 py-2 text-xs text-red-500">{detail.data.task.error}</div> : null}
            {proMode ? (
              <div className="rounded-lg bg-[var(--surface-container-low)] p-2 font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]">
                <div>task#{detail.data.task.id} · datasetId={detail.data.task.datasetId ?? '—'} · runId={detail.data.task.runId ?? '—'} · modelId={detail.data.task.modelId ?? '—'} · stage={detail.data.task.stage}</div>
                <div className="mt-1 grid gap-2 md:grid-cols-2">
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap">params={JSON.stringify(detail.data.task.params, null, 1)}</pre>
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap">stage_state={JSON.stringify(detail.data.task.stageState, null, 1)}</pre>
                </div>
              </div>
            ) : null}

            {/* 当前进度 */}
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-container-low)] p-4">
              <div className="text-sm font-semibold text-[var(--text-primary)]">{stageLine(detail.data.task, detailRun.data?.run)}</div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--surface-container-high)]">
                <div className={cn('h-full rounded-full transition-all', detail.data.task.status === 'failed' ? 'bg-red-400' : detail.data.task.status === 'done' ? 'bg-emerald-500' : 'bg-[var(--accent,#2f6fdd)]')}
                  style={{ width: `${taskPct(detail.data.task, detailRun.data?.run)}%` }} />
              </div>
              {machine ? <div className="mt-2 text-[11px] text-[var(--text-muted)]">机器：{machineZh} · load {machine.load_ratio}×核 · 空闲内存 {Math.round(machine.mem_free_mb / 102.4) / 10}GB / {Math.round(machine.mem_total_mb / 102.4) / 10}GB</div> : null}
            </div>

            <AlarmStrip taskId={detail.data.task.id} />

            {/* 四阶段时间线 */}
            <div className="flex flex-col">
              {STEPS.map((step, i) => {
                const si = stepIndexOf(detail.data.task.stage);
                const isDone = si > i || detail.data.task.stage === 'done';
                const isActive = si === i && detail.data.task.status === 'active';
                const isFail = si === i && detail.data.task.status === 'failed';
                const s = detail.data.task.stageState || {};
                const Icon = step.icon;
                let result = '等待中';
                if (step.key === 'collect' && (isDone || isActive || isFail)) result = `发现 ${s.discovered || 0} · 抽取 ${s.crawled || 0} · 质检通过 ${detail.data.docStats?.passed ?? '—'}${detail.data.docStats?.dropped ? ` · 丢弃 ${detail.data.docStats.dropped}` : ''}`;
                if (step.key === 'build' && (isDone || isActive)) result = detail.data.samples ? `样本 ${detail.data.samples.train + detail.data.samples.eval}（train ${detail.data.samples.train} / holdout ${detail.data.samples.eval}）` : '等待中';
                if (step.key === 'train' && (isDone || isActive)) {
                  const r = detailRun.data?.run;
                  result = r ? `${r.status === 'done' ? '训练完成' : `进行中 ${r.progress?.step ?? 0} steps`} · loss ${r.progress?.loss ?? r.evalResult?.holdout_loss ?? '—'}${r.progress?.eta_s && r.status !== 'done' ? ` · ${fmtEta(r.progress.eta_s)}` : ''}` : '等待中';
                }
                if (step.key === 'eval' && (isDone || isActive)) {
                  result = s.judge_n ? `judge ${s.judge_n} 题（成绩见模型仓库卡片）` : isActive ? '评测中…' : '等待中';
                }
                const expanded = openStep === step.key;
                return (
                  <div key={step.key} className="flex gap-3">
                    <div className="flex flex-col items-center">
                      <div className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-2',
                        isFail ? 'border-red-500 bg-red-500/10 text-red-500'
                          : isDone ? 'border-emerald-500 bg-emerald-500/10 text-emerald-600'
                          : isActive ? 'animate-pulse border-[var(--accent,#2f6fdd)] bg-blue-500/10 text-[var(--accent,#2f6fdd)]'
                          : 'border-dashed border-[var(--outline,#bbb)]/60 text-[var(--text-muted)]/60')}>
                        {isDone ? <Check size={14} /> : <Icon size={14} />}
                      </div>
                      {i < STEPS.length - 1 ? <div className={cn('my-1 w-px flex-1', isDone ? 'bg-emerald-500/40' : 'bg-[var(--outline,#ccc)]/40')} /> : null}
                    </div>
                    <div className="min-w-0 flex-1 pb-4">
                      <button className="flex w-full items-baseline gap-2 text-left" onClick={() => setOpenStep(expanded ? null : step.key)}>
                        <span className={cn('text-sm font-semibold', isActive ? 'text-[var(--accent,#2f6fdd)]' : isDone ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]')}>
                          {['①', '②', '③', '④'][i]} {step.zh}
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)]">{step.hint}</span>
                        <ChevronDown size={12} className={cn('ml-auto shrink-0 text-[var(--text-muted)] transition-transform', expanded ? 'rotate-180' : '')} />
                      </button>
                      <div className={cn('mt-0.5 text-xs', isFail ? 'text-red-500' : 'text-[var(--text-secondary)]')}>{result}</div>
                      {expanded ? (
                        <div className="mt-2 flex flex-col gap-2 rounded-lg bg-[var(--surface-container-low)] p-3">
                          {step.key === 'collect' ? (
                            <>
                              {stepDocs.data?.docs?.length ? <ScoreHist docs={stepDocs.data.docs} /> : <div className="text-xs text-[var(--text-muted)]">暂无质检评分数据</div>}
                              <div className="max-h-48 overflow-y-auto text-[11px]">
                                {(stepDocs.data?.docs || []).slice(0, 30).map((d) => (
                                  <button key={d.id} onClick={() => setDocId(d.id)} className="flex w-full items-center gap-2 border-b border-[var(--border)]/50 py-1 text-left hover:bg-[var(--surface-container)]">
                                    <span className="w-14 shrink-0 text-[var(--text-muted)]">{DOC_STATUS_ZH[d.status] || d.status}</span>
                                    <span className="min-w-0 flex-1 truncate">{d.title || d.url}</span>
                                    <span className="w-8 shrink-0 tabular-nums">{d.qualityScore != null ? `${d.qualityScore}分` : ''}</span>
                                  </button>
                                ))}
                                {!stepDocs.data && stepDocs.isLoading ? <div className="py-2 text-[var(--text-muted)]">加载中…</div> : null}
                              </div>
                            </>
                          ) : null}
                          {step.key === 'build' ? (
                            detail.data.task.datasetId ? (
                              <button onClick={() => setDatasetId(detail.data.task.datasetId)} className="flex items-center gap-2 text-xs text-[var(--accent,#2f6fdd)] hover:underline">
                                <FileText size={12} /> 查看数据集 #{detail.data.task.datasetId}（样本明细）
                              </button>
                            ) : <div className="text-xs text-[var(--text-muted)]">数据集尚未生成</div>
                          ) : null}
                          {step.key === 'train' ? (
                            detail.data.task.runId ? (
                              <>
                                <LossSpark points={detailRun.data?.run?.lossHistory || []} />
                                <ResourceMonitor runId={detail.data.task.runId} />
                              </>
                            ) : <div className="text-xs text-[var(--text-muted)]">尚未开始训练</div>
                          ) : null}
                          {step.key === 'eval' ? (
                            detailRun.data?.run?.evalResult ? (
                              <>
                                <LossBars evalResult={detailRun.data.run.evalResult} />
                                <div className="text-[11px] text-[var(--text-muted)]">
                                  评测口径：holdout loss = 微调模型与基线（未训练同基座）在同一保留集上的交叉熵；
                                  judge = 同题分别由微调模型与网关参考模型（{detail.data.task.params?.judge_model || 'deepseek-v4.1-flash'}）作答，LLM 评审判胜负。
                                  135M 量级跑输大模型属正常，重点看 holdout loss 下降幅度。
                                </div>
                              </>
                            ) : <div className="text-xs text-[var(--text-muted)]">评测未开始</div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 阶段日志（默认收起） */}
            <div className="rounded-lg border border-[var(--border)]">
              <button onClick={() => setShowLogs(!showLogs)} className="flex w-full items-center gap-1.5 px-3 py-2 text-xs text-[var(--text-muted)] hover:bg-[var(--surface-container)]">
                <ChevronRight size={12} className={cn('transition-transform', showLogs ? 'rotate-90' : '')} />
                阶段日志（排障用）
              </button>
              {showLogs ? (
                <div className="max-h-56 overflow-y-auto border-t border-[var(--border)] p-2 font-mono text-[11px] leading-relaxed">
                  {(detail.data.logs || []).map((l) => (
                    <div key={l.id} className={cn(l.level === 'error' ? 'text-red-500' : l.level === 'warn' ? 'text-amber-600' : 'text-[var(--text-secondary)]')}>
                      [{new Date(l.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}] {l.stage}: {l.message}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </Dialog>

      {/* ── 语料预览 ── */}
      <Dialog open={!!docId} onClose={() => setDocId(null)} title={docOne.data?.doc?.title || '语料预览'} size="lg" className="max-w-3xl">
        {docOne.data?.doc ? (
          <div className="flex flex-col gap-2">
            <div className="text-xs text-[var(--text-muted)]">
              <a href={docOne.data.doc.url} target="_blank" rel="noreferrer" className="underline">{docOne.data.doc.url}</a>
              {' · '}{DOC_STATUS_ZH[docOne.data.doc.status] || docOne.data.doc.status}
              {docOne.data.doc.qualityScore != null ? ` · 质检 ${docOne.data.doc.qualityScore} 分` : ''} · {docOne.data.doc.charCount} 字
              {docOne.data.doc.dropReason ? ` · 丢弃原因：${docOne.data.doc.dropReason}` : ''}
            </div>
            <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap rounded border border-[var(--border)] bg-[var(--surface-container-low)] p-3 text-[12px] leading-relaxed text-[var(--text-primary)]">
              {docOne.data.doc.mdPreview || '（无正文）'}
            </pre>
          </div>
        ) : null}
      </Dialog>

      {/* ── 数据集详情 ── */}
      <Dialog open={!!datasetId} onClose={() => setDatasetId(null)} title={`数据集 #${datasetId}（随机抽样 24 条）`} size="lg" className="max-w-3xl">
        <div className="flex flex-col gap-2">
          {dsOne.data?.dataset ? (
            <div className="text-xs text-[var(--text-muted)]">train 样本 {dsOne.data.dataset.sampleCount} · holdout {dsOne.data.dataset.evalCount} · 状态 {dsOne.data.dataset.status}</div>
          ) : null}
          <div className="max-h-[60vh] overflow-y-auto">
            {(dsOne.data?.samples || []).map((sm) => (
              <div key={sm.id} className="mb-2 rounded border border-[var(--border)] bg-[var(--surface-container-low)] p-2.5 text-[12px]">
                <div className="mb-1 flex gap-2 text-[10px] text-[var(--text-muted)]">
                  <span>{sm.kind === 'sft' ? 'SFT 样本' : 'CPT 文本'}</span>{sm.isEval ? <span className="text-blue-500">holdout</span> : null}{sm.canary ? <span className="text-amber-600">canary</span> : null}
                </div>
                {sm.messages ? (
                  sm.messages.map((m, i) => <p key={i} className="mb-0.5"><span className="font-semibold">{m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : m.role}:</span> {String(m.content).slice(0, 320)}</p>)
                ) : (
                  <p className="line-clamp-4">{sm.text}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      </Dialog>

      {/* ── Run 详情弹窗 ── */}
      <Dialog open={!!runId} onClose={() => setRunId(null)} title={runOne.data?.run ? `训练 Run #${runOne.data.run.id}` : '训练 Run'} size="lg">
        {runOne.data?.run ? (
          <div className="flex flex-col gap-3">
            <div className="text-xs text-[var(--text-muted)]">
              {STATUS_ZH[runOne.data.run.status] || runOne.data.run.status} · step {runOne.data.run.progress?.step ?? 0}/{runOne.data.run.progress?.total_steps ?? '?'} · {runOne.data.run.progress?.tok_s ?? '—'} tok/s · {runOne.data.run.baseModel}
            </div>
            <LossSpark points={runOne.data.run.lossHistory} />
            <ResourceMonitor runId={runOne.data.run.id} />
            <div className="flex justify-end">
              <Button variant="ghost" size="sm" onClick={() => { fetchJson(`/api/ft/runs/${runOne.data.run.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'cancel' }) }).then(() => runOne.mutate()); }}>取消 Run</Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}

// ═══════════════════════════ 专业控制台 ═══════════════════════════

const TABLE_CLS = 'w-full border-collapse text-left text-[11px]';
const TH_CLS = 'border-b border-[var(--border)] px-2 py-1.5 font-semibold text-[var(--text-muted)] whitespace-nowrap';
const TD_CLS = 'border-b border-[var(--border)]/50 px-2 py-1 align-top text-[var(--text-secondary)]';

function Section({ icon: Icon, title, extra, children }) {
  return (
    <section className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-container-lowest,#fff)] p-3">
      <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
        <Icon size={13} /> {title}
        <div className="ml-auto flex items-center gap-2 font-normal">{extra}</div>
      </div>
      {children}
    </section>
  );
}

function ProConsole({ onPreviewDoc }) {
  const [view, setView] = useState('tasks'); // tasks | docs | train | sys
  const [selTask, setSelTask] = useState(null);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pb-4">
      <div className="flex flex-wrap items-center gap-1 text-[11px]">
        <span className="mr-1 text-[var(--text-muted)]">实时轮询 · 所有数据来自 agent/worker 落库的原始记录：</span>
        {[['tasks', '任务矩阵'], ['docs', '语料抓取明细'], ['train', '训练采样与报警'], ['sys', '系统']].map(([k, label]) => (
          <button key={k} onClick={() => setView(k)}
            className={cn('rounded px-2.5 py-1', view === k ? 'bg-blue-500/10 font-semibold text-[var(--accent,#2f6fdd)]' : 'text-[var(--text-muted)] hover:bg-[var(--surface-container)]')}>
            {label}
          </button>
        ))}
      </div>

      {view === 'tasks' ? (
        <div className={cn('grid gap-3', selTask ? 'lg:grid-cols-[1fr_420px]' : '')}>
          <TaskMatrix selectedId={selTask} onSelect={(id) => setSelTask(id === selTask ? null : id)} />
          {selTask ? <LiveTaskRail taskId={selTask} /> : null}
        </div>
      ) : null}
      {view === 'docs' ? <DocsBrowser onPreviewDoc={onPreviewDoc} /> : null}
      {view === 'train' ? <TrainPanel /> : null}
      {view === 'sys' ? <SysPanel /> : null}
    </div>
  );
}

// ── 任务矩阵：全部任务 × 全部原始计数 ──────────────────────────────────────
function TaskMatrix({ selectedId, onSelect }) {
  const { data, mutate } = useSWR('/api/ft/tasks', fetchJson, { refreshInterval: 3000 });
  const rows = data?.tasks || [];
  const [busy, setBusy] = useState(false);
  const doAct = async (id, action) => {
    setBusy(true);
    try {
      await fetchJson(`/api/ft/tasks/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
      mutate();
    } finally { setBusy(false); }
  };
  return (
    <Section icon={Gauge} title={`任务矩阵（${rows.length}）`} extra={<span className="text-[10px] text-[var(--text-muted)]">点行展开实况轨道</span>}>
      <div className="overflow-x-auto">
        <table className={TABLE_CLS}>
          <thead>
            <tr>
              {['id', '状态', '阶段', 'topic', '发现', '抽取', '评过', '通过', '丢弃', '重复', '失败', '样本', 'run', 'llm用', '更新', '操作'].map((h) => <th key={h} className={TH_CLS}>{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => {
              const s = t.stageState || {};
              return (
                <tr key={t.id} onClick={() => onSelect(t.id)}
                  className={cn('cursor-pointer hover:bg-[var(--surface-container)]', selectedId === t.id && 'bg-blue-500/5')}>
                  <td className={TD_CLS}>{t.id}</td>
                  <td className={TD_CLS}><span className={cn('rounded px-1 py-0.5 text-[10px]',
                    t.status === 'active' ? 'bg-blue-500/10 text-blue-500' : t.status === 'done' ? 'bg-emerald-500/10 text-emerald-600' : t.status === 'failed' ? 'bg-red-500/10 text-red-500' : 'bg-[var(--surface-container-high)]')}>{STATUS_ZH[t.status] || t.status}</span></td>
                  <td className={TD_CLS}>{t.stage}</td>
                  <td className={cn(TD_CLS, 'max-w-[220px] truncate')} title={t.topic}>{t.topic}</td>
                  <td className={TD_CLS}>{s.discovered ?? '—'}</td>
                  <td className={TD_CLS}>{s.crawled ?? '—'}</td>
                  <td className={TD_CLS}>{s.scored ?? '—'}</td>
                  <td className={TD_CLS}>{t.passedDocs}</td>
                  <td className={TD_CLS}>{t.docStats?.dropped ?? '—'}</td>
                  <td className={TD_CLS}>{t.docStats?.dup ?? '—'}</td>
                  <td className={TD_CLS}>{t.docStats?.error ?? '—'}</td>
                  <td className={TD_CLS}>{t.sampleCount}</td>
                  <td className={TD_CLS}>{t.runId ? `#${t.runId}` : '—'}</td>
                  <td className={TD_CLS}>{s.llm_used ?? 0}</td>
                  <td className={TD_CLS}>{fmtDate(t.updatedAt)}</td>
                  <td className={TD_CLS}>
                    <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
                      {t.status === 'active' ? <button disabled={busy} onClick={() => doAct(t.id, 'pause')} className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[10px]">暂停</button> : null}
                      {['paused', 'failed'].includes(t.status) ? <button disabled={busy} onClick={() => doAct(t.id, 'resume')} className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[10px]">继续</button> : null}
                      {t.status === 'failed' ? <button disabled={busy} onClick={() => doAct(t.id, 'retry')} className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[10px]">重试</button> : null}
                      {t.status === 'failed' ? <button disabled={busy} title="清空发现状态，重新扩词换一批来源搜索" onClick={() => doAct(t.id, 'rediscover')} className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[10px]">重搜</button> : null}
                      {['active', 'paused'].includes(t.status) ? <button disabled={busy} onClick={() => doAct(t.id, 'cancel')} className="rounded border border-red-300/60 px-1.5 py-0.5 text-[10px] text-red-500">取消</button> : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

// ── 实况轨道：选中任务的 stage_state / run 进度 / 参数编辑 / 日志尾 ─────────
function LiveTaskRail({ taskId }) {
  const detail = useSWR(taskId ? `/api/ft/tasks/${taskId}?logs=400` : null, fetchJson, { refreshInterval: 3000 });
  const t = detail.data?.task;
  return (
    <div className="flex flex-col gap-3">
      <Section icon={Terminal} title={`实况轨道 · task#${taskId}`} extra={t ? <span className="text-[10px] text-[var(--text-muted)]">{STATUS_ZH[t.status]} / {t.stage}</span> : null}>
        {!t ? <div className="text-xs text-[var(--text-muted)]">加载中…</div> : (
          <div className="flex flex-col gap-2 text-[11px]">
            {t.error ? <div className="rounded bg-red-500/5 px-2 py-1 text-red-500">{t.error}</div> : null}
            {t.runId ? <RunMini runId={t.runId} /> : <div className="text-[var(--text-muted)]">尚无 run（未到训练阶段）</div>}
            <div>
              <div className="mb-1 font-semibold text-[var(--text-muted)]">stage_state（agent 阶段状态机原始值）</div>
              <pre className="max-h-44 overflow-auto whitespace-pre-wrap rounded bg-[var(--surface-container-low)] p-2 font-mono text-[10px]">{JSON.stringify(t.stageState, null, 1)}</pre>
            </div>
          </div>
        )}
      </Section>
      {t ? <ParamsEditor task={t} /> : null}
      {t ? <LogTail taskId={taskId} logs={detail.data?.logs || []} /> : null}
    </div>
  );
}

function RunMini({ runId }) {
  const { data } = useSWR(runId ? `/api/ft/runs/${runId}` : null, fetchJson, { refreshInterval: 2000 });
  const r = data?.run;
  if (!r) return <div className="text-[var(--text-muted)]">run#{runId} 加载中…</div>;
  const p = r.progress || {};
  return (
    <div className="rounded border border-[var(--border)] p-2">
      <div className="mb-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px]">
        <span>run#{r.id}</span><span>{STATUS_ZH[r.status] || r.status}</span>
        <span>step {p.step ?? 0}/{p.total_steps ?? '?'}</span>
        <span>loss {p.loss ?? r.evalResult?.holdout_loss ?? '—'}</span>
        <span>{p.tok_s ?? '—'} tok/s</span>
        {p.eta_s ? <span>{fmtEta(p.eta_s)}</span> : null}
        <span>phase={p.phase || '—'}</span>
        <span>samples={p.samples ?? '—'}</span>
      </div>
      <LossSpark points={r.lossHistory || []} />
      {r.evalResult ? <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap rounded bg-[var(--surface-container-low)] p-2 font-mono text-[10px]">eval_result={JSON.stringify(r.evalResult, null, 1)}</pre> : null}
    </div>
  );
}

const PARAM_FIELDS = [
  ['target_samples', '样本目标', 10, 2000, 0],
  ['quality_min', '质检阈值', 0, 10, 0],
  ['max_docs', '语料上限', 10, 1000, 0],
  ['judge_n', 'judge 题数', 3, 30, 0],
  ['llm_cap', 'LLM 预算', 0, 6000, 0],
  ['depth', '采集深度', 1, 3, 0],
  ['epochs', '轮数 epochs', 1, 10, 0],
  ['lr', '学习率 lr', null, null, 5],
  ['lora_r', 'LoRA r', 4, 64, 0],
  ['lora_alpha', 'LoRA α', 4, 128, 0],
  ['max_len', 'max_len', null, null, 0],
  ['eval_ratio', 'holdout %', 5, 50, 0],
];
const FROZEN_AFTER_RUN = ['epochs', 'lr', 'lora_r', 'lora_alpha', 'max_len', 'base_model'];

function ParamsEditor({ task }) {
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  useEffect(() => { setForm({ ...task.params, eval_ratio: Math.round((task.params?.eval_ratio ?? 0.1) * 100), seed_urls: (task.params?.seed_urls || []).join('\n') }); }, [task.id]); // eslint-disable-line
  if (!form) return null;
  const frozen = new Set(task.runId ? FROZEN_AFTER_RUN : []);
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await fetchJson(`/api/ft/tasks/${task.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          params: {
            ...form,
            lr: Number(form.lr), epochs: Number(form.epochs), max_len: Number(form.max_len),
            eval_ratio: Number(form.eval_ratio) / 100,
            auto_train: !!form.auto_train, auto_serve: !!form.auto_serve,
            seed_urls: form.seed_urls.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean),
          },
        }),
      });
      setMsg('已保存：自下一阶段起生效');
    } catch (e) { setMsg(`失败：${e.message}`); } finally { setBusy(false); }
  };
  return (
    <Section icon={Database} title={`参数在线编辑 · task#${task.id}`}
      extra={<span className="text-[10px] text-[var(--text-muted)]">{task.runId ? 'run 已创建：灰底字段已冻结' : 'run 未创建：全部可改'}</span>}>
      <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-[11px] md:grid-cols-3">
        {PARAM_FIELDS.map(([k, label, min, max, step]) => (
          <label key={k} className={cn('flex flex-col gap-0.5', frozen.has(k) && 'opacity-45')}>
            <span className="text-[var(--text-muted)]">{label}</span>
            <input type="number" min={min ?? undefined} max={max ?? undefined} step={step || undefined} disabled={frozen.has(k)}
              value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })}
              className="w-full rounded border border-[var(--border)] bg-transparent px-1.5 py-1 font-mono text-[var(--text-primary)]" />
          </label>
        ))}
        <label className={cn('flex flex-col gap-0.5', frozen.has('base_model') && 'opacity-45')}>
          <span className="text-[var(--text-muted)]">base_model</span>
          <select disabled={frozen.has('base_model')} value={form.base_model || ''} onChange={(e) => setForm({ ...form, base_model: e.target.value })}
            className="w-full rounded border border-[var(--border)] bg-transparent px-1 py-1 text-[var(--text-primary)]">
            {BASE_OPTIONS.map((b) => <option key={b.id} value={b.id}>{b.id}</option>)}
          </select>
        </label>
        <label className="flex items-end gap-1.5 pb-1 text-[11px]">
          <input type="checkbox" checked={!!form.auto_train} onChange={(e) => setForm({ ...form, auto_train: e.target.checked })} />自动开训
          <input type="checkbox" checked={!!form.auto_serve} onChange={(e) => setForm({ ...form, auto_serve: e.target.checked })} />自动上线
        </label>
        <label className="col-span-2 flex flex-col gap-0.5 md:col-span-3">
          <span className="text-[var(--text-muted)]">seed_urls（每行一个）</span>
          <textarea rows={2} value={form.seed_urls} onChange={(e) => setForm({ ...form, seed_urls: e.target.value })}
            className="w-full rounded border border-[var(--border)] bg-transparent px-1.5 py-1 font-mono text-[10px]" />
        </label>
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" onClick={save} disabled={busy}>{busy ? '保存中…' : '保存参数'}</Button>
        {msg ? <span className="text-[11px] text-[var(--text-muted)]">{msg}</span> : null}
      </div>
    </Section>
  );
}

function LogTail({ taskId, logs }) {
  const [level, setLevel] = useState('all');
  const rows = logs.filter((l) => level === 'all' || l.level === level).slice(0, 80);
  return (
    <Section icon={Terminal} title="阶段日志尾（实时）" extra={
      <div className="flex gap-1">
        {[['all', '全部'], ['warn', 'warn'], ['error', 'error']].map(([k, label]) => (
          <button key={k} onClick={() => setLevel(k)} className={cn('rounded px-1.5 py-0.5 text-[10px]', level === k ? 'bg-blue-500/10 text-[var(--accent,#2f6fdd)]' : 'text-[var(--text-muted)]')}>{label}</button>
        ))}
      </div>}>
      <div className="max-h-56 overflow-y-auto rounded bg-[var(--surface-container-low)] p-2 font-mono text-[10px] leading-relaxed">
        {rows.map((l) => (
          <div key={l.id} className={cn(l.level === 'error' ? 'text-red-500' : l.level === 'warn' ? 'text-amber-600' : 'text-[var(--text-secondary)]')}>
            {new Date(l.createdAt).toLocaleTimeString('zh-CN', { hour12: false })} [{l.stage}] {l.message}
          </div>
        ))}
        {!rows.length ? <div className="text-[var(--text-muted)]">暂无匹配日志</div> : null}
      </div>
    </Section>
  );
}

// ── 语料抓取明细 ────────────────────────────────────────────────────────────
function DocsBrowser({ onPreviewDoc }) {
  const tasks = useSWR('/api/ft/tasks', fetchJson, { refreshInterval: 10000 }).data?.tasks || [];
  const [taskId, setTaskId] = useState('');
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const LIMIT = 50;
  const key = `/api/ft/docs?${taskId ? `task_id=${taskId}&` : ''}${status ? `status=${status}&` : ''}${q ? `q=${encodeURIComponent(q)}&` : ''}limit=${LIMIT}&offset=${page * LIMIT}`;
  const { data, isLoading } = useSWR(key, fetchJson, { refreshInterval: 5000 });
  const rows = data?.docs || [];
  const total = data?.total ?? rows.length;
  return (
    <Section icon={Search} title={`语料抓取明细（${total} 条）`} extra={<span className="text-[10px] text-[var(--text-muted)]">5s 轮询 · 点行预览正文</span>}>
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <select value={taskId} onChange={(e) => { setTaskId(e.target.value); setPage(0); }} className="rounded border border-[var(--border)] bg-transparent px-1.5 py-1">
          <option value="">全部任务</option>
          {tasks.map((t) => <option key={t.id} value={t.id}>#{t.id} {t.topic.slice(0, 18)}</option>)}
        </select>
        <select value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }} className="rounded border border-[var(--border)] bg-transparent px-1.5 py-1">
          <option value="">全部状态</option>
          {Object.entries(DOC_STATUS_ZH).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <input value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} placeholder="搜标题/URL…" className="w-44 rounded border border-[var(--border)] bg-transparent px-2 py-1" />
        <div className="ml-auto flex items-center gap-1">
          <button disabled={page === 0} onClick={() => setPage(page - 1)} className="rounded border border-[var(--border)] px-2 py-0.5 disabled:opacity-40">上一页</button>
          <span className="tabular-nums text-[var(--text-muted)]">{page + 1} / {Math.max(1, Math.ceil(total / LIMIT))}</span>
          <button disabled={(page + 1) * LIMIT >= total} onClick={() => setPage(page + 1)} className="rounded border border-[var(--border)] px-2 py-0.5 disabled:opacity-40">下一页</button>
        </div>
      </div>
      <div className="max-h-[62vh] overflow-auto">
        <table className={TABLE_CLS}>
          <thead><tr>{['id', '状态', '质检', '字数', 'domain', '来源', '标题/URL', '丢弃原因', '更新'].map((h) => <th key={h} className={TH_CLS}>{h}</th>)}</tr></thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.id} onClick={() => onPreviewDoc(d.id)} className="cursor-pointer hover:bg-[var(--surface-container)]">
                <td className={TD_CLS}>{d.id}</td>
                <td className={TD_CLS}>{DOC_STATUS_ZH[d.status] || d.status}</td>
                <td className={TD_CLS}>{d.qualityScore ?? '—'}</td>
                <td className={TD_CLS}>{d.charCount ?? '—'}</td>
                <td className={cn(TD_CLS, 'max-w-[120px] truncate')}>{d.domain}</td>
                <td className={cn(TD_CLS, 'max-w-[70px] truncate')}>{d.source}</td>
                <td className={cn(TD_CLS, 'max-w-[280px] truncate')} title={d.url}>{d.title || d.url}</td>
                <td className={cn(TD_CLS, 'max-w-[140px] truncate')} title={d.dropReason}>{d.dropReason || ''}</td>
                <td className={TD_CLS}>{fmtDate(d.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {isLoading && !rows.length ? <div className="p-3 text-center text-xs text-[var(--text-muted)]">加载中…</div> : null}
        {!isLoading && !rows.length ? <div className="p-3 text-center text-xs text-[var(--text-muted)]">无匹配记录</div> : null}
      </div>
    </Section>
  );
}

// ── 训练采样与报警 ──────────────────────────────────────────────────────────
function TrainPanel() {
  const runs = useSWR('/api/ft/runs', fetchJson, { refreshInterval: 5000 }).data?.runs || [];
  const [sel, setSel] = useState(null);
  useEffect(() => { if (!sel && runs.length) setSel(runs[0].id); }, [runs, sel]);
  const metrics = useSWR(sel ? `/api/ft/metrics?run_id=${sel}` : null, fetchJson, { refreshInterval: 3000 });
  const series = metrics.data?.series || [];
  const csv = () => {
    const head = 't,load_ratio,mem_free_mb,cpu_pct,mem_rss_mb,step,loss,tok_s';
    const body = series.map((r) => [r.t, r.load_ratio, r.mem_free_mb, r.cpu_pct, r.mem_rss_mb, r.step, r.loss, r.tok_s].join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([`${head}\n${body}`], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = `ft_metrics_run${sel}.csv`; a.click();
    URL.revokeObjectURL(url);
  };
  const run = runs.find((r) => r.id === sel);
  return (
    <div className="flex flex-col gap-3">
      <Section icon={Gauge} title="训练采样明细（10s/点，worker 采样线程）" extra={
        <div className="flex items-center gap-2">
          <select value={sel ?? ''} onChange={(e) => setSel(Number(e.target.value))} className="rounded border border-[var(--border)] bg-transparent px-1.5 py-1 text-[11px]">
            {runs.map((r) => <option key={r.id} value={r.id}>run#{r.id} · task#{r.taskId ?? '—'} · {r.status}</option>)}
          </select>
          <Button size="sm" variant="ghost" onClick={csv} disabled={!series.length}><Download size={12} /> CSV</Button>
        </div>}>
        {run ? (
          <div className="mb-2 flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            <span>base={run.baseModel}</span><span>epochs={run.epochs}</span><span>adapter={run.adapterPath || '—'}</span>
            {run.error ? <span className="text-red-500">error={run.error.slice(0, 80)}</span> : null}
          </div>
        ) : null}
        {series.length ? (
          <div className="max-h-[52vh] overflow-auto">
            <table className={TABLE_CLS}>
              <thead><tr>{['时间', '整机负载×', '空闲内存MB', '训练CPU%', '训练RSS MB', 'step', 'loss', 'tok/s'].map((h) => <th key={h} className={TH_CLS}>{h}</th>)}</tr></thead>
              <tbody>
                {series.slice(-80).reverse().map((r, i) => (
                  <tr key={i}>
                    <td className={TD_CLS}>{r.t}</td>
                    <td className={cn(TD_CLS, r.load_ratio >= 1.5 ? 'text-red-500' : r.load_ratio >= 1.0 ? 'text-amber-600' : '')}>{r.load_ratio}</td>
                    <td className={cn(TD_CLS, r.mem_free_mb < 1800 ? 'text-red-500' : r.mem_free_mb < 3200 ? 'text-amber-600' : '')}>{r.mem_free_mb}</td>
                    <td className={TD_CLS}>{r.cpu_pct}</td>
                    <td className={TD_CLS}>{r.mem_rss_mb}</td>
                    <td className={TD_CLS}>{r.step ?? '—'}</td>
                    <td className={TD_CLS}>{r.loss ?? '—'}</td>
                    <td className={TD_CLS}>{r.tok_s ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {series.length > 80 ? <div className="py-1 text-center text-[10px] text-[var(--text-muted)]">仅显示最近 80 行，CSV 含全部 {series.length} 点</div> : null}
          </div>
        ) : <div className="text-xs text-[var(--text-muted)]">{sel ? '该 run 无采样数据' : '暂无 run'}</div>}
      </Section>
      <AlarmFeed />
    </div>
  );
}

function AlarmFeed() {
  const [level, setLevel] = useState('all');
  const { data } = useSWR('/api/ft/metrics', fetchJson, { refreshInterval: 5000 });
  const alarms = (data?.alarms || []).filter((a) => level === 'all' || a.level === level);
  return (
    <Section icon={Bell} title="全局报警流（最近 30 条）" extra={
      <div className="flex gap-1">
        {[['all', '全部'], ['critical', 'critical'], ['warn', 'warn']].map(([k, label]) => (
          <button key={k} onClick={() => setLevel(k)} className={cn('rounded px-1.5 py-0.5 text-[10px]', level === k ? 'bg-blue-500/10 text-[var(--accent,#2f6fdd)]' : 'text-[var(--text-muted)]')}>{label}</button>
        ))}
      </div>}>
      <div className="max-h-64 overflow-y-auto">
        <table className={TABLE_CLS}>
          <thead><tr>{['时间', '级别', '种类', 'task', 'run', '信息'].map((h) => <th key={h} className={TH_CLS}>{h}</th>)}</tr></thead>
          <tbody>
            {alarms.map((a) => (
              <tr key={a.id}>
                <td className={TD_CLS}>{a.at}</td>
                <td className={cn(TD_CLS, a.level === 'critical' ? 'text-red-500' : 'text-amber-600')}>{a.level}</td>
                <td className={TD_CLS}>{ALARM_ZH[a.kind] || a.kind}</td>
                <td className={TD_CLS}>{a.taskId ?? '—'}</td>
                <td className={TD_CLS}>{a.runId ?? '—'}</td>
                <td className={cn(TD_CLS, 'max-w-[420px] truncate')} title={a.message}>{a.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!alarms.length ? <div className="p-2 text-center text-xs text-[var(--text-muted)]">无报警记录</div> : null}
      </div>
    </Section>
  );
}

// 占位图标（AlarmFeed 标题用）已替换为 Bell

// ── 系统面板 ────────────────────────────────────────────────────────────────
function SysPanel() {
  const summary = useSWR('/api/ft/summary', fetchJson, { refreshInterval: 3000 });
  const tasks = useSWR('/api/ft/tasks', fetchJson, { refreshInterval: 5000 }).data?.tasks || [];
  const models = useSWR('/api/ft/models', fetchJson, { refreshInterval: 5000 }).data;
  const m = summary.data?.machine;
  const gates = [
    ['开工内存门槛（不开训）', '空闲内存 < 3200MB'],
    ['中途内存线（不开新步/合并）', '空闲内存 < 1800MB'],
    ['训练降速（throttle）', 'load ≥ 1.0×核'],
    ['训练暂停让路（crit 停 60s 后）', 'load ≥ 1.5×核'],
    ['agent 爬取让路', 'load ≥ 1.2×核 或 空闲内存 < 1600MB'],
    ['报警推送', 'critical 持续 60s / 心跳丢失 >3min，>5min 自动转 crashed 续训'],
  ];
  return (
    <div className="flex flex-col gap-3">
      <Section icon={Gauge} title="机器探针（3s 轮询）" extra={m ? <span className="font-mono text-[10px] text-[var(--text-muted)]">{m.cores} 核 / {Math.round(m.mem_total_mb / 102.4) / 10}GB</span> : null}>
        {m ? (
          <div className="grid grid-cols-2 gap-2 font-mono text-[11px] md:grid-cols-4">
            <div className="rounded border border-[var(--border)] p-2"><div className="text-[10px] text-[var(--text-muted)]">load1</div><b>{m.load1}</b></div>
            <div className="rounded border border-[var(--border)] p-2"><div className="text-[10px] text-[var(--text-muted)]">负载水位</div><b className={m.load_ratio >= 1.5 ? 'text-red-500' : m.load_ratio >= 1.0 ? 'text-amber-600' : 'text-emerald-600'}>{m.load_ratio}×</b></div>
            <div className="rounded border border-[var(--border)] p-2"><div className="text-[10px] text-[var(--text-muted)]">空闲内存</div><b className={m.mem_free_mb < 1800 ? 'text-red-500' : m.mem_free_mb < 3200 ? 'text-amber-600' : 'text-emerald-600'}>{m.mem_free_mb}MB</b></div>
            <div className="rounded border border-[var(--border)] p-2"><div className="text-[10px] text-[var(--text-muted)]">总量</div><b>{m.mem_total_mb}MB</b></div>
          </div>
        ) : <div className="text-xs text-[var(--text-muted)]">加载中…</div>}
      </Section>
      <Section icon={Database} title="门控阈值（WP11 收紧后，代码默认+env 双处生效）">
        <table className={TABLE_CLS}>
          <tbody>{gates.map(([k, v]) => <tr key={k}><td className={TD_CLS}>{k}</td><td className={cn(TD_CLS, 'font-mono')}>{v}</td></tr>)}</tbody>
        </table>
      </Section>
      <Section icon={Terminal} title="LLM 预算占用（每任务已用 / 上限）">
        <table className={TABLE_CLS}>
          <thead><tr>{['task', 'llm_used', 'llm_cap', '阶段'].map((h) => <th key={h} className={TH_CLS}>{h}</th>)}</tr></thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={t.id}>
                <td className={TD_CLS}>#{t.id} {t.topic.slice(0, 24)}</td>
                <td className={TD_CLS}>{t.stageState?.llm_used ?? 0}</td>
                <td className={TD_CLS}>{t.params?.llm_cap || 1500}</td>
                <td className={TD_CLS}>{t.stage}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
      <Section icon={MessageSquare} title="推理服务">
        <div className="text-[11px]">
          {models?.serve
            ? <span className="text-emerald-600">✓ 在线 · 模型 {models.serve.id} · OpenAI 端点 http://127.0.0.1:3010/v1</span>
            : <span className="text-[var(--text-muted)]">空闲（模型仓库「上线服务」启动）· OpenAI 端点 http://127.0.0.1:3010/v1</span>}
          <div className="mt-1 text-[10px] text-[var(--text-muted)]">模型数 {models?.models?.length ?? '—'} · 在线 {(models?.models || []).filter((x) => x.serving).length}</div>
        </div>
      </Section>
    </div>
  );
}
