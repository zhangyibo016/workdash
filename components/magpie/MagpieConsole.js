'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  KeyRound,
  Loader2,
  PlugZap,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  Send,
  Trash2,
} from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';

const TABS = [
  { id: 'overview', label: '总览' },
  { id: 'providers', label: '供应商' },
  { id: 'models', label: '模型' },
  { id: 'routing', label: '路由组' },
  { id: 'keys', label: '网关密钥' },
];

const PERIODS = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'all', label: '全部' },
];

function fmtInt(value) {
  const n = Number(value || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)} M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)} k`;
  return String(Math.round(n));
}

function fmtUsd(value) {
  return `$${Number(value || 0).toFixed(4)}`;
}

function fmtWhen(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function errorText(data) {
  const err = data?.error;
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  return err.message || err.code || '未知错误';
}

/** magpie 的 provider id 只收小写字母、数字和连字符。 */
function slugId(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function call(path, options = {}) {
  const res = await fetch(`/api/magpie/${path}`, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

function Tile({ label, value, hint }) {
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-3">
      <div className="text-label-md font-medium text-[var(--text-secondary)]">
        {label}
      </div>
      <div className="mt-1 text-lg font-semibold tabular-nums text-[var(--text-primary)]">
        {value}
      </div>
      {hint ? (
        <div className="mt-0.5 text-xs text-[var(--text-tertiary)]">{hint}</div>
      ) : null}
    </div>
  );
}

function Notice({ notice }) {
  if (!notice) return null;
  const tone =
    notice.tone === 'error'
      ? 'border-[color:color-mix(in_srgb,var(--error)_35%,transparent)] bg-[color:color-mix(in_srgb,var(--error-container)_14%,transparent)] text-[var(--on-error-container)]'
      : 'border-[color:color-mix(in_srgb,var(--accent)_35%,transparent)] bg-[var(--accent-muted)] text-[var(--accent)]';
  return (
    <div className={cn('mb-4 rounded-lg border px-3 py-2 text-sm', tone)}>
      {notice.text}
    </div>
  );
}

export default function MagpieConsole({ baseUrl, webUrl, hasAdminKey }) {
  const [tab, setTab] = useState('overview');
  const [period, setPeriod] = useState('7d');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);

  const [status, setStatus] = useState(null);
  const [usage, setUsage] = useState(null);
  const [requests, setRequests] = useState(null);
  const [quotas, setQuotas] = useState(null);
  const [providers, setProviders] = useState(null);
  const [models, setModels] = useState(null);
  const [groups, setGroups] = useState(null);
  const [keys, setKeys] = useState(null);
  const [issuedKey, setIssuedKey] = useState(null);
  const [newKeyName, setNewKeyName] = useState('');

  const [chatModel, setChatModel] = useState('auto/step-5-preview');
  const [chatPrompt, setChatPrompt] = useState('只回复四个字：链路正常');
  const [chatReply, setChatReply] = useState(null);
  const [chatBusy, setChatBusy] = useState(false);

  const [showAdd, setShowAdd] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [form, setForm] = useState({
    name: '',
    id: '',
    base: '',
    key: '',
    models: '',
    protocol: 'openai',
  });

  const flash = useCallback((tone, text) => {
    setNotice({ tone, text });
    if (tone === 'ok') {
      setTimeout(() => setNotice((n) => (n?.text === text ? null : n)), 4000);
    }
  }, []);

  const load = useCallback(
    async (which) => {
      setBusy(true);
      try {
        if (which === 'overview' || which === 'all') {
          const [hello, usageRes, reqRes, quotaRes] = await Promise.all([
            call('api/hello'),
            call(`v1/magpie/usage?period=${period}`),
            call(`v1/magpie/usage/requests?period=${period}&limit=25`),
            call('v1/magpie/quotas'),
          ]);
          setStatus({
            online: hello.ok,
            version: hello.data?.version || '',
          });
          if (!hello.ok) flash('error', `网关无响应：${errorText(hello.data)}`);
          setUsage(usageRes.ok ? usageRes.data : null);
          setRequests(reqRes.ok ? reqRes.data : null);
          setQuotas(quotaRes.ok ? quotaRes.data : null);
          if (!usageRes.ok) flash('error', `用量读取失败：${errorText(usageRes.data)}`);
        }
        if (which === 'providers' || which === 'all') {
          const res = await call('v1/magpie/admin/providers');
          setProviders(res.ok ? res.data.providers || [] : null);
          if (!res.ok) flash('error', `供应商读取失败：${errorText(res.data)}`);
        }
        if (which === 'models' || which === 'all') {
          const res = await call('v1/models');
          setModels(res.ok ? res.data.data || [] : null);
          if (!res.ok) flash('error', `模型目录读取失败：${errorText(res.data)}`);
        }
        if (which === 'routing' || which === 'all') {
          const res = await call('v1/magpie/admin/routing-groups');
          setGroups(res.ok ? res.data.groups || [] : null);
          if (!res.ok) flash('error', `路由组读取失败：${errorText(res.data)}`);
        }
        if (which === 'keys' || which === 'all') {
          const res = await call('v1/magpie/admin/gateway-keys');
          setKeys(res.ok ? res.data.keys || [] : null);
          if (!res.ok) flash('error', `网关密钥读取失败：${errorText(res.data)}`);
        }
      } finally {
        setBusy(false);
      }
    },
    [flash, period],
  );

  useEffect(() => {
    load(tab === 'overview' ? 'all' : tab);
  }, [load, tab]);

  const act = useCallback(
    async (label, path, body, reload) => {
      setBusy(true);
      try {
        const res = await call(path, { method: 'POST', body });
        if (res.ok) {
          flash('ok', `${label}成功`);
          await load(reload);
        } else {
          flash('error', `${label}失败：${errorText(res.data)}`);
        }
        return res;
      } finally {
        setBusy(false);
      }
    },
    [flash, load],
  );

  const byModel = useMemo(
    () => (requests?.by?.model || []).slice(0, 8),
    [requests],
  );
  const byCaller = useMemo(
    () => (requests?.by?.callerKey || []).slice(0, 8),
    [requests],
  );
  const rows = useMemo(() => (requests?.rows || []).slice(0, 12), [requests]);
  const quotasList = useMemo(() => quotas?.data || [], [quotas]);

  const modelOptions = useMemo(
    () => (models || []).map((m) => ({ value: m.id, label: m.id })),
    [models],
  );

  const sendChat = useCallback(async () => {
    setChatBusy(true);
    setChatReply(null);
    try {
      const res = await call('v1/chat/completions', {
        method: 'POST',
        body: {
          model: chatModel,
          messages: [{ role: 'user', content: chatPrompt }],
          max_tokens: 300,
        },
      });
      if (!res.ok) {
        setChatReply({ error: errorText(res.data) });
      } else {
        const message = res.data?.choices?.[0]?.message || {};
        setChatReply({
          text: message.content || '(空回复)',
          usage: res.data?.usage,
          model: res.data?.model,
        });
      }
    } finally {
      setChatBusy(false);
    }
  }, [chatModel, chatPrompt]);

  /** 新增供应商：id 留空则按名称自动生成（magpie 只要小写字母/数字/连字符）。 */
  const submitProvider = useCallback(async () => {
    const name = form.name.trim();
    const base = form.base.trim().replace(/\/+$/, '');
    const key = form.key.trim();
    const id = (form.id.trim() || slugId(name)).toLowerCase();
    if (!name || !base || !key) {
      flash('error', '名称、接口地址和 API key 都要填');
      return;
    }
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
      flash('error', `id「${id}」不合法：只能用小写字母、数字和连字符`);
      return;
    }
    const models = form.models
      .split(/[,，\s]+/)
      .map((m) => m.trim())
      .filter(Boolean);
    const body = { id, name, key };
    if (form.protocol === 'anthropic') body.anthropic = base;
    else body.chat = base;
    if (models.length) body.models = models;

    setAddBusy(true);
    try {
      const res = await call('v1/magpie/admin/provider/save', {
        method: 'POST',
        body,
      });
      if (!res.ok) {
        flash('error', `新增供应商失败：${errorText(res.data)}`);
        return;
      }
      flash('ok', `已添加供应商「${name}」`);
      setForm({ name: '', id: '', base: '', key: '', models: '', protocol: 'openai' });
      setShowAdd(false);
      await load('all');
    } finally {
      setAddBusy(false);
    }
  }, [flash, form, load]);

  const removeProvider = useCallback(
    async (provider) => {
      if (
        !window.confirm(
          `删除供应商「${provider.name}」？它的密钥会一并移除，引用它的路由组和模型立刻不可用。`,
        )
      )
        return;
      await act(
        `删除 ${provider.name}`,
        'v1/magpie/admin/provider/delete',
        { id: provider.id },
        'all',
      );
    },
    [act],
  );

  return (
    <div className="space-y-4">
      <Notice notice={notice} />

      {!hasAdminKey ? (
        <div className="rounded-lg border border-[color:color-mix(in_srgb,var(--warning)_40%,transparent)] bg-[color:color-mix(in_srgb,var(--warning)_12%,transparent)] px-3 py-2 text-sm text-[var(--text-primary)]">
          尚未配置 Magpie 管理密钥，供应商 / 路由组 / 网关密钥只能看不能改。到
          <span className="mx-1 font-medium">Settings → Magpie</span>
          填一个带管理权限的 gateway key（<code>magpie gateway-key admin &lt;id&gt; any</code>）。
        </div>
      ) : null}

      <div className="flex items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)]">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={cn(
              '-mb-px shrink-0 border-b-2 px-3 py-2 text-sm font-medium transition-colors',
              tab === item.id
                ? 'border-[var(--accent)] text-[var(--accent)]'
                : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            )}
          >
            {item.label}
          </button>
        ))}
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto shrink-0"
          disabled={busy}
          onClick={() => load(tab === 'overview' ? 'all' : tab)}
        >
          <RefreshCw size={14} className={cn(busy && 'animate-spin')} />
          刷新
        </Button>
      </div>

      {tab === 'overview' ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <Tile
              label="网关"
              value={status?.online ? '在线' : '离线'}
              hint={status?.version ? `v${status.version}` : baseUrl}
            />
            <Tile label="模型" value={fmtInt(models?.length)} />
            <Tile label="供应商" value={fmtInt(providers?.length)} />
            <Tile label="路由组" value={fmtInt(groups?.length)} />
            <Tile label="网关密钥" value={fmtInt(keys?.length)} />
            <Tile
              label="调用"
              value={fmtInt(usage?.calls)}
              hint={`错误 ${fmtInt(usage?.errors)}`}
            />
          </div>

          <Card>
            <CardHeader className="flex flex-wrap items-center gap-2">
              <CardTitle className="flex-1">用量</CardTitle>
              <div className="flex items-center gap-1">
                {PERIODS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => setPeriod(p.value)}
                    className={cn(
                      'rounded-md px-2 py-1 text-xs transition-colors',
                      period === p.value
                        ? 'bg-[var(--accent-muted)] text-[var(--accent)]'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                <Tile label="输入 token" value={fmtInt(usage?.input)} />
                <Tile label="输出 token" value={fmtInt(usage?.output)} />
                <Tile label="缓存读" value={fmtInt(usage?.cache_read)} />
                <Tile label="推理 token" value={fmtInt(usage?.reasoning)} />
                <Tile label="成本" value={fmtUsd(usage?.cost)} hint="按标价估算" />
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                <div>
                  <div className="mb-2 text-sm font-medium text-[var(--text-secondary)]">
                    按模型
                  </div>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>模型</TableHead>
                        <TableHead className="text-right">调用</TableHead>
                        <TableHead className="text-right">token</TableHead>
                        <TableHead className="text-right">成本</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {byModel.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={4} className="text-center text-[var(--text-tertiary)]">
                            暂无数据
                          </TableCell>
                        </TableRow>
                      ) : (
                        byModel.map((row) => (
                          <TableRow key={row.id || row.name}>
                            <TableCell className="max-w-[220px] truncate" title={row.id}>
                              {row.name || row.id}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {fmtInt(row.calls)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {fmtInt(Number(row.input || 0) + Number(row.output || 0))}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {fmtUsd(row.cost)}
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </div>
                <div>
                  <div className="mb-2 text-sm font-medium text-[var(--text-secondary)]">
                    按调用方密钥
                  </div>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>密钥</TableHead>
                        <TableHead className="text-right">调用</TableHead>
                        <TableHead className="text-right">token</TableHead>
                        <TableHead className="text-right">成本</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {byCaller.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={4} className="text-center text-[var(--text-tertiary)]">
                            暂无数据
                          </TableCell>
                        </TableRow>
                      ) : (
                        byCaller.map((row) => (
                          <TableRow key={row.id || row.name}>
                            <TableCell className="max-w-[220px] truncate" title={row.id}>
                              {row.name || row.id}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {fmtInt(row.calls)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {fmtInt(Number(row.input || 0) + Number(row.output || 0))}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {fmtUsd(row.cost)}
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </div>
              </div>

              {quotasList.length ? (
                <div>
                  <div className="mb-2 text-sm font-medium text-[var(--text-secondary)]">
                    上游余额 / 配额
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {quotasList.map((q) => (
                      <Badge key={q.provider} variant="secondary">
                        {q.name || q.provider}
                        {q.balance ? ` · ${q.balance}` : ''}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>最近请求</CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>时间</TableHead>
                    <TableHead>调用方</TableHead>
                    <TableHead>请求模型</TableHead>
                    <TableHead>实际模型</TableHead>
                    <TableHead className="text-right">输入</TableHead>
                    <TableHead className="text-right">输出</TableHead>
                    <TableHead className="text-right">耗时</TableHead>
                    <TableHead className="text-right">状态</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={8} className="text-center text-[var(--text-tertiary)]">
                        暂无请求
                      </TableCell>
                    </TableRow>
                  ) : (
                    rows.map((row) => (
                      <TableRow key={row.route_id}>
                        <TableCell className="tabular-nums">{fmtWhen(row.t)}</TableCell>
                        <TableCell className="max-w-[140px] truncate" title={row.callerKeyName}>
                          {row.callerKeyName || row.agent || '—'}
                        </TableCell>
                        <TableCell className="max-w-[180px] truncate" title={row.req}>
                          {row.req || '—'}
                        </TableCell>
                        <TableCell className="max-w-[160px] truncate" title={row.served}>
                          {row.served || '—'}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {fmtInt(row.in)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {fmtInt(row.out)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {row.ms ? `${(row.ms / 1000).toFixed(1)}s` : '—'}
                        </TableCell>
                        <TableCell className="text-right">
                          <Badge variant={row.status === 200 ? 'default' : 'destructive'}>
                            {row.status ?? '—'}
                          </Badge>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>测试对话</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  list="magpie-model-options"
                  value={chatModel}
                  onChange={(e) => setChatModel(e.target.value)}
                  className="max-w-xs"
                  placeholder="auto/step-5-preview"
                />
                <datalist id="magpie-model-options">
                  {modelOptions.map((m) => (
                    <option key={m.value} value={m.value} />
                  ))}
                </datalist>
                <Input
                  value={chatPrompt}
                  onChange={(e) => setChatPrompt(e.target.value)}
                  className="min-w-[220px] flex-1"
                  placeholder="输入一句话"
                />
                <Button size="sm" disabled={chatBusy} onClick={sendChat}>
                  {chatBusy ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                  发送
                </Button>
              </div>
              {chatReply ? (
                <div
                  className={cn(
                    'rounded-lg border px-3 py-2 text-sm',
                    chatReply.error
                      ? 'border-[color:color-mix(in_srgb,var(--error)_35%,transparent)] text-[var(--on-error-container)]'
                      : 'border-[var(--border)] bg-[var(--surface-card)] text-[var(--text-primary)]',
                  )}
                >
                  {chatReply.error ? (
                    <>失败：{chatReply.error}</>
                  ) : (
                    <>
                      <div className="whitespace-pre-wrap">{chatReply.text}</div>
                      <div className="mt-1 text-xs text-[var(--text-tertiary)]">
                        {chatReply.model} · 输入 {fmtInt(chatReply.usage?.prompt_tokens)} /
                        输出 {fmtInt(chatReply.usage?.completion_tokens)}
                      </div>
                    </>
                  )}
                </div>
              ) : null}
            </CardContent>
          </Card>
        </div>
      ) : null}

      {tab === 'providers' ? (
        <div className="space-y-4">
          <Card>
            <CardHeader className="flex flex-wrap items-center gap-2">
              <CardTitle className="flex-1">供应商</CardTitle>
              <Button
                variant={showAdd ? 'secondary' : 'default'}
                size="sm"
                disabled={!hasAdminKey}
                title={hasAdminKey ? undefined : '需要先配置管理密钥'}
                onClick={() => setShowAdd((v) => !v)}
              >
                <Plus size={14} />
                新增供应商
              </Button>
            </CardHeader>
            <CardContent>
              <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>名称</TableHead>
                  <TableHead>地址</TableHead>
                  <TableHead className="text-right">模型</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {providers === null ? (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center text-[var(--text-tertiary)]">
                      读取中…
                    </TableCell>
                  </TableRow>
                ) : providers.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center text-[var(--text-tertiary)]">
                      暂无供应商
                    </TableCell>
                  </TableRow>
                ) : (
                  providers.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell>
                        <div className="font-medium text-[var(--text-primary)]">{p.name}</div>
                        <div className="text-xs text-[var(--text-tertiary)]">{p.id}</div>
                      </TableCell>
                      <TableCell className="max-w-[220px] truncate text-xs" title={p.chat}>
                        {p.chat || p.host || '—'}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {fmtInt((p.models || []).length)}
                      </TableCell>
                      <TableCell>
                        {p.off ? (
                          <Badge variant="secondary">已停用</Badge>
                        ) : p.ready ? (
                          <Badge variant="default">就绪</Badge>
                        ) : (
                          <Badge variant="outline">未就绪</Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            title={p.off ? '启用' : '停用'}
                            onClick={() =>
                              act(
                                p.off ? `启用 ${p.name}` : `停用 ${p.name}`,
                                `v1/magpie/admin/provider/${p.off ? 'on' : 'off'}`,
                                { id: p.id },
                                'providers',
                              )
                            }
                          >
                            {p.off ? <Power size={14} /> : <PowerOff size={14} />}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            title="测试连通"
                            onClick={() =>
                              act(
                                `测试 ${p.name}`,
                                'v1/magpie/admin/provider/test',
                                { id: p.id },
                                'providers',
                              )
                            }
                          >
                            <PlugZap size={14} />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            title="重新拉取模型列表"
                            onClick={() =>
                              act(
                                `刷新 ${p.name} 模型`,
                                'v1/magpie/admin/provider/models',
                                { id: p.id },
                                'providers',
                              )
                            }
                          >
                            <RefreshCw size={14} />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy || !hasAdminKey}
                            title={hasAdminKey ? '删除供应商' : '需要先配置管理密钥'}
                            onClick={() => removeProvider(p)}
                          >
                            <Trash2 size={14} />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

          {showAdd ? (
            <Card>
              <CardHeader>
                <CardTitle>新增供应商</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-label-md font-medium text-[var(--text-secondary)]">
                      名称
                    </span>
                    <Input
                      value={form.name}
                      onChange={(e) => setForm({ ...form, name: e.target.value })}
                      placeholder="例如：机房中转 / DeepSeek 官方"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-label-md font-medium text-[var(--text-secondary)]">
                      id（留空按名称自动生成）
                    </span>
                    <Input
                      value={form.id}
                      onChange={(e) => setForm({ ...form, id: e.target.value })}
                      placeholder="my-relay"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-label-md font-medium text-[var(--text-secondary)]">
                      接口协议
                    </span>
                    <select
                      value={form.protocol}
                      onChange={(e) => setForm({ ...form, protocol: e.target.value })}
                      className="h-9 w-full rounded-[10px] border border-[var(--btn-outline-border)] bg-transparent px-2 text-sm text-[var(--text-primary)]"
                    >
                      <option value="openai">OpenAI 兼容（/v1/chat/completions）</option>
                      <option value="anthropic">Anthropic 兼容（/v1/messages）</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-label-md font-medium text-[var(--text-secondary)]">
                      接口地址
                    </span>
                    <Input
                      value={form.base}
                      onChange={(e) => setForm({ ...form, base: e.target.value })}
                      placeholder="https://api.example.com/v1"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-label-md font-medium text-[var(--text-secondary)]">
                      API key
                    </span>
                    <Input
                      type="password"
                      value={form.key}
                      onChange={(e) => setForm({ ...form, key: e.target.value })}
                      placeholder="sk-…"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-label-md font-medium text-[var(--text-secondary)]">
                      模型列表（可选，逗号分隔）
                    </span>
                    <Input
                      value={form.models}
                      onChange={(e) => setForm({ ...form, models: e.target.value })}
                      placeholder="留空则自动向对方拉取"
                    />
                  </label>
                </div>
                <div className="flex items-center gap-2">
                  <Button size="sm" disabled={addBusy} onClick={submitProvider}>
                    {addBusy ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
                    添加
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setShowAdd(false)}>
                    取消
                  </Button>
                  <span className="text-xs text-[var(--text-tertiary)]">
                    本地 Ollama / LM Studio 不需要 key，地址填 http://主机:11434/v1 即可
                  </span>
                </div>
              </CardContent>
            </Card>
          ) : null}
        </div>
      ) : null}

      {tab === 'models' ? (
        <Card>
          <CardHeader>
            <CardTitle>模型目录</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>模型 ID</TableHead>
                  <TableHead>名称</TableHead>
                  <TableHead>提供方</TableHead>
                  <TableHead className="text-right">上下文</TableHead>
                  <TableHead>推理</TableHead>
                  <TableHead>输入模态</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {models === null ? (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center text-[var(--text-tertiary)]">
                      读取中…
                    </TableCell>
                  </TableRow>
                ) : models.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="text-center text-[var(--text-tertiary)]">
                      暂无模型
                    </TableCell>
                  </TableRow>
                ) : (
                  models.map((m) => (
                    <TableRow key={m.id}>
                      <TableCell className="max-w-[240px] truncate font-medium" title={m.id}>
                        {m.id}
                      </TableCell>
                      <TableCell className="max-w-[180px] truncate" title={m.display_name}>
                        {m.display_name || '—'}
                      </TableCell>
                      <TableCell className="text-xs text-[var(--text-secondary)]">
                        {m.owned_by || '—'}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {m.context_window ? fmtInt(m.context_window) : '—'}
                      </TableCell>
                      <TableCell>
                        {m.reasoning ? (
                          <span className="text-xs text-[var(--text-secondary)]">
                            {(m.reasoning_levels || []).join('/') || '是'}
                          </span>
                        ) : (
                          <span className="text-xs text-[var(--text-tertiary)]">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-[var(--text-secondary)]">
                        {(m.modalities?.input || []).join(', ') || 'text'}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : null}

      {tab === 'routing' ? (
        <Card>
          <CardHeader>
            <CardTitle>路由组</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-[var(--text-tertiary)]">
              同名模型被多个供应商服务时会自动生成路由组，请求按组成员依次尝试，一个配额用完自动切下一家。
            </p>
            {groups === null ? (
              <div className="py-6 text-center text-sm text-[var(--text-tertiary)]">读取中…</div>
            ) : groups.length === 0 ? (
              <div className="py-6 text-center text-sm text-[var(--text-tertiary)]">
                暂无路由组
              </div>
            ) : (
              groups.map((g) => (
                <div
                  key={g.id}
                  className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-3 py-2.5"
                >
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-[var(--text-primary)]">{g.name}</span>
                    <code className="text-xs text-[var(--text-tertiary)]">{g.id}</code>
                    {g.auto ? <Badge variant="secondary">自动</Badge> : null}
                    {g.ready ? (
                      <Badge variant="default">
                        <Check size={11} className="mr-1" />
                        就绪
                      </Badge>
                    ) : (
                      <Badge variant="outline">未就绪</Badge>
                    )}
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {(g.members || []).map((m) => (
                      <span
                        key={m}
                        className="rounded bg-[var(--surface-container-high)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]"
                      >
                        {m}
                      </span>
                    ))}
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      ) : null}

      {tab === 'keys' ? (
        <Card>
          <CardHeader className="flex flex-wrap items-center gap-2">
            <CardTitle className="flex-1">网关密钥</CardTitle>
            <Input
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              placeholder="新密钥名称，如 stack-xxx"
              className="max-w-[220px]"
            />
            <Button
              size="sm"
              disabled={busy || !newKeyName.trim()}
              onClick={async () => {
                const res = await act(
                  '创建密钥',
                  'v1/magpie/admin/gateway-keys/add-key',
                  { name: newKeyName.trim() },
                  'keys',
                );
                if (res.ok) {
                  const created = (res.data?.keys || []).find(
                    (k) => k.name === newKeyName.trim(),
                  );
                  setIssuedKey(created?.key || null);
                  setNewKeyName('');
                }
              }}
            >
              <KeyRound size={14} />
              新建
            </Button>
          </CardHeader>
          <CardContent className="space-y-3">
            {issuedKey ? (
              <div className="rounded-lg border border-[color:color-mix(in_srgb,var(--warning)_40%,transparent)] bg-[color:mix(in_srgb,var(--warning)_12%,transparent)] px-3 py-2 text-sm">
                <div className="font-medium text-[var(--text-primary)]">
                  新密钥只显示这一次，请立即复制：
                </div>
                <code className="mt-1 block break-all font-mono text-xs">{issuedKey}</code>
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-1"
                  onClick={() => setIssuedKey(null)}
                >
                  知道了
                </Button>
              </div>
            ) : null}
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>名称</TableHead>
                  <TableHead>密钥</TableHead>
                  <TableHead>管理权限</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {keys === null ? (
                  <TableRow>
                    <TableCell colSpan={4} className="text-center text-[var(--text-tertiary)]">
                      读取中…
                    </TableCell>
                  </TableRow>
                ) : keys.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="text-center text-[var(--text-tertiary)]">
                      暂无密钥
                    </TableCell>
                  </TableRow>
                ) : (
                  keys.map((k) => (
                    <TableRow key={k.id}>
                      <TableCell className="font-medium">{k.name}</TableCell>
                      <TableCell className="font-mono text-xs text-[var(--text-secondary)]">
                        {k.masked || '—'}
                      </TableCell>
                      <TableCell>
                        {k.admin ? (
                          <Badge variant="default">{k.admin}</Badge>
                        ) : (
                          <span className="text-xs text-[var(--text-tertiary)]">无</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            title="删除密钥"
                            onClick={async () => {
                              if (
                                !window.confirm(
                                  `删除网关密钥「${k.name}」？使用它的服务会立刻 401。`,
                                )
                              )
                                return;
                              await act(
                                '删除密钥',
                                'v1/magpie/admin/gateway-keys/remove-key',
                                { key: k.id },
                                'keys',
                              );
                            }}
                          >
                            <Trash2 size={14} />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            <p className="text-xs text-[var(--text-tertiary)]">
              停用 / 限额 / 可用模型范围请用 Magpie 完整界面或{' '}
              <code>magpie gateway-key</code> 命令；管理权限（
              <code>magpie gateway-key admin &lt;id&gt; any</code>）出于安全设计只能由命令行授予，
              管理 API 不能提升调用者自己的权限。这里覆盖新建和删除。
            </p>
          </CardContent>
        </Card>
      ) : null}

      {webUrl ? (
        <div className="pt-2 text-center text-xs text-[var(--text-tertiary)]">
          更完整的管理（订阅登录、意图路由、隐私脱敏、插件）在{' '}
          <a href={webUrl} target="_blank" rel="noreferrer" className="underline">
            Magpie 完整界面
          </a>
          。
        </div>
      ) : null}
    </div>
  );
}
