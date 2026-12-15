'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import {
  AudioLines,
  Check,
  CircleAlert,
  Loader2,
  Mic,
  Plus,
  Search,
  ShieldCheck,
  Square,
  Trash2,
  Upload,
  UserRound,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const API = '/voiceprint-api/v1/speaker';
const MAX_SECONDS = 20;
const STORAGE_KEY = 'wd-voiceprint-person';
const PEOPLE_API = '/api/meetings/people';

const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

function pickMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  return MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

function extensionFor(mime) {
  if (mime.includes('mp4')) return 'm4a';
  if (mime.includes('ogg')) return 'ogg';
  return 'webm';
}

async function apiError(res) {
  try {
    const body = await res.json();
    return body?.detail || body?.message || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** Microphone capture: record to a Blob, or pick an existing audio file. */
function useRecorder() {
  const [phase, setPhase] = useState('idle'); // idle | recording | ready
  const [seconds, setSeconds] = useState(0);
  const [blob, setBlob] = useState(null);
  const [url, setUrl] = useState(null);
  const [error, setError] = useState(null);
  const mediaRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(null);

  const cleanup = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    mediaRef.current?.stream?.getTracks?.().forEach((track) => track.stop());
    mediaRef.current = null;
  }, []);

  useEffect(
    () => () => {
      cleanup();
      if (url) URL.revokeObjectURL(url);
    },
    [cleanup, url],
  );

  const setResult = useCallback((nextBlob) => {
    setBlob(nextBlob);
    setUrl((old) => {
      if (old) URL.revokeObjectURL(old);
      return URL.createObjectURL(nextBlob);
    });
    setPhase('ready');
  }, []);

  const stop = useCallback(() => {
    mediaRef.current?.stop?.();
  }, []);

  const start = useCallback(async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('浏览器不支持麦克风录音（需要 HTTPS 或 localhost）');
      return;
    }
    if (typeof MediaRecorder === 'undefined') {
      setError('浏览器不支持 MediaRecorder');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const mimeType = pickMimeType();
      const recorder = new MediaRecorder(
        stream,
        mimeType ? { mimeType } : undefined,
      );
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0)
          chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        cleanup();
        const next = new Blob(chunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        if (next.size < 1000) {
          setError('这段录音太短了，至少说一两句话再停');
          setPhase('idle');
          return;
        }
        setResult(next);
      };
      mediaRef.current = recorder;
      setBlob(null);
      setUrl((old) => {
        if (old) URL.revokeObjectURL(old);
        return null;
      });
      setSeconds(0);
      recorder.start(250);
      setPhase('recording');
      const startedAt = Date.now();
      timerRef.current = setInterval(() => {
        const elapsed = (Date.now() - startedAt) / 1000;
        setSeconds(elapsed);
        if (elapsed >= MAX_SECONDS) recorder.stop();
      }, 100);
    } catch (err) {
      cleanup();
      setError(
        err?.name === 'NotAllowedError'
          ? '麦克风权限被拒绝，请在浏览器地址栏允许后重试'
          : `无法打开麦克风：${err?.message || err}`,
      );
      setPhase('idle');
    }
  }, [cleanup, setResult]);

  const reset = useCallback(() => {
    cleanup();
    setPhase('idle');
    setSeconds(0);
    setBlob(null);
    setUrl((old) => {
      if (old) URL.revokeObjectURL(old);
      return null;
    });
    setError(null);
  }, [cleanup]);

  const useFile = useCallback(
    (file) => {
      if (!file) return;
      cleanup();
      setError(null);
      setSeconds(0);
      setResult(file);
    },
    [cleanup, setResult],
  );

  return {
    phase,
    seconds,
    blob,
    url,
    error,
    start,
    stop,
    reset,
    useFile,
    setError,
  };
}

function RecordButton({ recorder, label }) {
  if (recorder.phase === 'recording') {
    return (
      <Button type="button" variant="destructive" onClick={recorder.stop}>
        <Square className="h-4 w-4" />
        停止录音 {recorder.seconds.toFixed(1)}s
      </Button>
    );
  }
  return (
    <Button
      type="button"
      onClick={recorder.start}
      disabled={recorder.phase !== 'idle'}
    >
      <Mic className="h-4 w-4" />
      {label}
    </Button>
  );
}

function RecorderPanel({ recorder, disabled, children }) {
  const fileInput = useRef(null);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <RecordButton recorder={recorder} label="开始录音" />
        <Button
          type="button"
          variant="outline"
          onClick={() => fileInput.current?.click()}
          disabled={disabled || recorder.phase === 'recording'}
        >
          <Upload className="h-4 w-4" />
          用已有音频
        </Button>
        <input
          ref={fileInput}
          type="file"
          accept="audio/*,video/*"
          className="hidden"
          onChange={(event) => {
            recorder.useFile(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
        {recorder.phase === 'ready' && (
          <Button type="button" variant="ghost" onClick={recorder.reset}>
            <X className="h-4 w-4" />
            重录
          </Button>
        )}
        {recorder.seconds > 0 && recorder.phase === 'recording' && (
          <span className="text-label-md tabular-nums text-[var(--text-tertiary)]">
            最长 {MAX_SECONDS}s
          </span>
        )}
      </div>

      {recorder.url && (
        <audio
          controls
          src={recorder.url}
          className="w-full max-w-md"
          preload="metadata"
        />
      )}
      {recorder.error && (
        <p className="flex items-start gap-1.5 text-label-md text-[var(--error-strong)]">
          <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {recorder.error}
        </p>
      )}
      {children}
    </div>
  );
}

function ScoreBar({ score, threshold }) {
  const pct = Math.max(0, Math.min(1, score)) * 100;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between text-label-sm">
        <span className="text-[var(--text-secondary)]">相似度</span>
        <span className="tabular-nums text-[var(--text-primary)]">
          {score.toFixed(3)} / 阈值 {threshold.toFixed(2)}
        </span>
      </div>
      <div className="relative h-2 overflow-hidden rounded-full bg-[var(--bg-tertiary)]">
        <div
          className={cn(
            'h-full rounded-full transition-all',
            score >= threshold ? 'bg-[var(--success)]' : 'bg-[var(--warning)]',
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function PersonPicker({ person, onSelect, disabled }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [people, setPeople] = useState([]);
  const [loading, setLoading] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [newName, setNewName] = useState('');
  const [newSlug, setNewSlug] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (cancelled) return;
      setLoading(true);
      try {
        const params = new URLSearchParams({ q: query.trim(), limit: '20' });
        const res = await fetch(`${PEOPLE_API}?${params.toString()}`, {
          cache: 'no-store',
        });
        const data = await res.json();
        if (!cancelled) {
          setPeople(Array.isArray(data.people) ? data.people : []);
        }
      } catch {
        if (!cancelled) setPeople([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query]);

  const createPerson = async () => {
    const displayName = newName.trim();
    if (!displayName) {
      setError('先填姓名');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await fetch(PEOPLE_API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          displayName,
          slug: newSlug.trim() || undefined,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
      onSelect?.({
        name: body?.person?.name || body?.person?.displayName,
        displayName: body?.person?.displayName || displayName,
      });
      setShowNew(false);
      setNewName('');
      setNewSlug('');
      setOpen(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-2">
      {person ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2">
          <UserRound className="h-4 w-4 text-[var(--accent)]" />
          <span className="min-w-0 flex-1 truncate text-body-md text-[var(--text-primary)]">
            {person.displayName}
          </span>
          <span className="max-w-[40%] truncate text-label-sm text-[var(--text-tertiary)]">
            people/{person.name}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => onSelect(null)}
          >
            更换
          </Button>
        </div>
      ) : (
        <div className="relative">
          <div className="flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2">
            <Search className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
            <input
              value={query}
              disabled={disabled}
              onFocus={() => setOpen(true)}
              onBlur={() => window.setTimeout(() => setOpen(false), 150)}
              onChange={(event) => {
                setQuery(event.target.value);
                setOpen(true);
              }}
              placeholder="搜索人物库，选择要关联的人"
              className="min-w-0 flex-1 bg-transparent text-body-md outline-none"
            />
          </div>
          {open && (
            <div className="absolute z-30 mt-1 max-h-64 w-full overflow-auto rounded-md border border-[var(--border)] bg-[var(--surface-card)] p-1 shadow-xl">
              {loading ? (
                <p className="px-2 py-2 text-label-sm text-[var(--text-tertiary)]">
                  读取中…
                </p>
              ) : people.length === 0 ? (
                <p className="px-2 py-2 text-label-sm text-[var(--text-tertiary)]">
                  人物库里没有匹配项
                </p>
              ) : (
                people.map((item) => (
                  <button
                    key={item.name}
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      onSelect(item);
                      setQuery('');
                      setOpen(false);
                    }}
                    className="block w-full rounded px-2 py-2 text-left hover:bg-[var(--surface-container-highest)]"
                  >
                    <span className="block truncate text-body-md text-[var(--text-primary)]">
                      {item.displayName}
                    </span>
                    <span className="block truncate text-label-sm text-[var(--text-tertiary)]">
                      people/{item.name}
                    </span>
                  </button>
                ))
              )}
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setShowNew(true)}
                className="mt-1 flex w-full items-center gap-1.5 rounded px-2 py-2 text-left text-body-md text-[var(--accent)] hover:bg-[var(--surface-container-highest)]"
              >
                <Plus className="h-4 w-4" />
                新建人物
              </button>
            </div>
          )}
        </div>
      )}

      {showNew && !person && (
        <div className="mt-3 space-y-2 rounded-md border border-[var(--border)] bg-[var(--surface-container-low)] p-3">
          <p className="text-label-md font-medium text-[var(--text-primary)]">
            新建人物页
          </p>
          <input
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            placeholder="姓名，例如 王五"
            className="w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-body-md outline-none focus:border-[var(--border-focus)]"
          />
          <input
            value={newSlug}
            onChange={(event) => setNewSlug(event.target.value)}
            placeholder="文件名，例如 wang-wu（可选）"
            className="w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-body-md outline-none focus:border-[var(--border-focus)]"
          />
          {error && (
            <p className="text-label-sm text-[var(--error-strong)]">{error}</p>
          )}
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              disabled={saving || !newName.trim()}
              onClick={createPerson}
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              创建并关联
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setShowNew(false);
                setError('');
              }}
            >
              取消
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function VoiceprintClient({ embedded = false } = {}) {
  const [person, setPerson] = useState(null);
  const [busy, setBusy] = useState(null); // 'enroll' | 'verify' | 'identify' | 'delete'
  const [notice, setNotice] = useState(null); // { kind: 'ok' | 'warn' | 'err', text }
  const [verifyResult, setVerifyResult] = useState(null);
  const [identifyResult, setIdentifyResult] = useState(null);
  const enroll = useRecorder();
  const verify = useRecorder();
  const identify = useRecorder();

  useEffect(() => {
    try {
      const saved = JSON.parse(
        window.localStorage.getItem(STORAGE_KEY) || 'null',
      );
      if (saved?.name) setPerson(saved);
    } catch {
      // ignore corrupt localStorage
    }
  }, []);

  const { data, isLoading, mutate } = useSWR(`${API}/speakers`, (url) =>
    fetch(url, { cache: 'no-store' }).then(async (res) => {
      if (!res.ok) throw new Error(await apiError(res));
      return res.json();
    }),
  );

  const speakers = data?.speakers || [];
  const threshold = data?.threshold ?? 0.62;
  const enrolled = person
    ? speakers.find((s) => (s.person_id || s.name) === person.name)
    : null;

  const selectPerson = (value) => {
    setPerson(value);
    setVerifyResult(null);
    if (value) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  };

  const submit = async (target, url, form) => {
    setBusy(target);
    setNotice(null);
    try {
      const res = await fetch(url, { method: 'POST', body: form });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`);
      return body;
    } finally {
      setBusy(null);
    }
  };

  const onEnroll = async () => {
    if (!person) {
      setNotice({ kind: 'err', text: '先从人物库选择这份声纹属于谁' });
      return;
    }
    if (!enroll.blob) return;
    const form = new FormData();
    form.append('person_id', person.name);
    form.append('display_name', person.displayName);
    form.append(
      'file',
      enroll.blob,
      `sample.${extensionFor(enroll.blob.type)}`,
    );
    try {
      const body = await submit('enroll', `${API}/enroll`, form);
      setNotice({
        kind: body.warning ? 'warn' : 'ok',
        text:
          body.warning ||
          `已录入 ${body.display_name || person.displayName} 的第 ${body.samples} 段（${body.duration_sec}s）` +
            (body.consistency != null
              ? `，与已有样本一致性 ${body.consistency.toFixed(2)}`
              : ''),
      });
      enroll.reset();
      setVerifyResult(null);
      mutate();
    } catch (err) {
      setNotice({ kind: 'err', text: err.message });
    }
  };

  const onVerify = async () => {
    if (!person) {
      setNotice({ kind: 'err', text: '先从人物库选择要验证的人' });
      return;
    }
    if (!verify.blob) return;
    const form = new FormData();
    form.append('person_id', person.name);
    form.append('file', verify.blob, `probe.${extensionFor(verify.blob.type)}`);
    try {
      const body = await submit('verify', `${API}/verify`, form);
      setVerifyResult(body);
      setNotice(null);
      verify.reset();
    } catch (err) {
      setNotice({ kind: 'err', text: err.message });
    }
  };

  const onIdentify = async () => {
    if (!identify.blob) return;
    const form = new FormData();
    form.append(
      'file',
      identify.blob,
      `probe.${extensionFor(identify.blob.type)}`,
    );
    try {
      const body = await submit('identify', `${API}/identify`, form);
      setIdentifyResult(body);
      setNotice(null);
      identify.reset();
    } catch (err) {
      setNotice({ kind: 'err', text: err.message });
    }
  };

  const onDelete = async (speaker) => {
    const personId = speaker.person_id || speaker.name;
    const label = speaker.display_name || personId;
    if (!window.confirm(`删除「${label}」的全部声纹样本？`)) return;
    setBusy('delete');
    try {
      const res = await fetch(
        `${API}/speakers?person_id=${encodeURIComponent(personId)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) throw new Error(await apiError(res));
      setNotice({ kind: 'ok', text: `已删除 ${label}` });
      setVerifyResult(null);
      setIdentifyResult(null);
      mutate();
    } catch (err) {
      setNotice({ kind: 'err', text: err.message });
    } finally {
      setBusy(null);
    }
  };

  // Inside the control console the card already supplies the title and frame,
  // so the standalone header and page width are dropped.
  const sectionCls = embedded
    ? 'rounded-xl border border-[color:color-mix(in_srgb,var(--outline-variant)_30%,transparent)] bg-[var(--bg-tertiary)]/60 p-3'
    : 'rounded-lg border border-[var(--border)] bg-[var(--surface-card)] p-4';

  return (
    <div
      className={cn(
        embedded ? 'space-y-3' : 'mx-auto w-full max-w-3xl space-y-4',
      )}
    >
      {!embedded && (
        <header className="space-y-1">
          <h1 className="flex items-center gap-2 text-headline-lg font-bold tracking-tight text-[var(--text-primary)]">
            <AudioLines className="h-6 w-6 text-[var(--accent)]" />
            声纹
          </h1>
          <p className="text-body-md leading-relaxed text-[var(--text-secondary)]">
            在本机用 CAM++ 提取说话人向量。声纹必须关联到人物库里的一个人，
            可以做 1:1 验证和 1:N 识别；音频只经浏览器送到本机侧车，不上传云端。
          </p>
        </header>
      )}

      <section className={sectionCls}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="block text-label-md font-medium text-[var(--text-secondary)]">
            关联人物
          </label>
          {enrolled && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-muted)] px-2.5 py-1 text-label-sm font-medium text-[var(--accent)]">
              <ShieldCheck className="h-3.5 w-3.5" />
              已注册 · {enrolled.samples} 段
            </span>
          )}
        </div>
        <PersonPicker
          person={person}
          onSelect={selectPerson}
          disabled={busy === 'enroll'}
        />
        <p className="mt-2 text-label-sm leading-relaxed text-[var(--text-tertiary)]">
          先选人物，再录入。建议在安静环境录 3 段，每段 3–10
          秒，正常语速说一段话。 用同一个麦克风，远离风扇和键盘。
        </p>
      </section>

      {notice && (
        <div
          className={cn(
            'flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-body-md',
            notice.kind === 'ok' &&
              'border-[var(--success)]/40 bg-[var(--success)]/10 text-[var(--success)]',
            notice.kind === 'warn' &&
              'border-[var(--warning)]/40 bg-[var(--warning)]/10 text-[var(--warning)]',
            notice.kind === 'err' &&
              'border-[var(--error)]/40 bg-[var(--error)]/10 text-[var(--error-strong)]',
          )}
        >
          {notice.kind === 'ok' ? (
            <Check className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span>{notice.text}</span>
        </div>
      )}

      <section className={sectionCls}>
        <h2 className="text-title-md font-semibold text-[var(--text-primary)]">
          录入一段
        </h2>
        <div className="mt-3">
          <RecorderPanel recorder={enroll} disabled={busy === 'enroll'}>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                onClick={onEnroll}
                disabled={!enroll.blob || busy === 'enroll' || !person}
              >
                {busy === 'enroll' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <AudioLines className="h-4 w-4" />
                )}
                录入 {person?.displayName || '这份声纹'}
              </Button>
              {!person && (
                <span className="text-label-sm text-[var(--text-tertiary)]">
                  先在上方从人物库选择关联的人
                </span>
              )}
              {enroll.phase === 'ready' && person && (
                <span className="text-label-sm text-[var(--text-tertiary)]">
                  确认这段是 {person.displayName} 本人，录错会污染平均值
                </span>
              )}
            </div>
          </RecorderPanel>
        </div>
      </section>

      <section className={sectionCls}>
        <h2 className="text-title-md font-semibold text-[var(--text-primary)]">
          验证一段
        </h2>
        <div className="mt-3">
          <RecorderPanel
            recorder={verify}
            disabled={busy === 'verify' || !person || !enrolled}
          >
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={onVerify}
                disabled={
                  !verify.blob || busy === 'verify' || !person || !enrolled
                }
              >
                {busy === 'verify' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ShieldCheck className="h-4 w-4" />
                )}
                验证是不是 {person?.displayName || '本人'}
              </Button>
              {!person && (
                <span className="text-label-sm text-[var(--text-tertiary)]">
                  先选择要验证的人
                </span>
              )}
              {person && !enrolled && (
                <span className="text-label-sm text-[var(--text-tertiary)]">
                  {person.displayName} 还没有声纹，先在上方录入
                </span>
              )}
            </div>
          </RecorderPanel>
        </div>

        {verifyResult && (
          <div className="mt-4 space-y-2 rounded-md border border-[var(--border)] bg-[var(--surface-container-low)] p-3">
            <div className="flex items-center justify-between">
              <span className="text-body-lg font-medium text-[var(--text-primary)]">
                {verifyResult.match ? '匹配' : '不匹配'}
              </span>
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-label-sm font-semibold',
                  verifyResult.match
                    ? 'bg-[var(--success)]/15 text-[var(--success)]'
                    : 'bg-[var(--warning)]/15 text-[var(--warning)]',
                )}
              >
                {verifyResult.samples} 段样本
              </span>
            </div>
            <ScoreBar
              score={verifyResult.score}
              threshold={verifyResult.threshold}
            />
            <p className="text-label-sm text-[var(--text-tertiary)]">
              刚录的这段 {verifyResult.duration_sec}
              s。同一句话说两次的分数通常在 0.75 以上；换麦克风或感冒时会掉到
              0.6 附近。
            </p>
          </div>
        )}
      </section>

      <section className={sectionCls}>
        <h2 className="text-title-md font-semibold text-[var(--text-primary)]">
          识别说话人
        </h2>
        <p className="mt-1 text-label-sm leading-relaxed text-[var(--text-tertiary)]">
          录一段未知说话人的音频，在已注册的人物里找最像的。Top 5
          候选都会列出来， 低于阈值的不会自动认定。
        </p>
        <div className="mt-3">
          <RecorderPanel recorder={identify} disabled={busy === 'identify'}>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={onIdentify}
                disabled={
                  !identify.blob || busy === 'identify' || speakers.length === 0
                }
              >
                {busy === 'identify' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <UserRound className="h-4 w-4" />
                )}
                识别这段是谁
              </Button>
              {speakers.length === 0 && (
                <span className="text-label-sm text-[var(--text-tertiary)]">
                  还没有已注册声纹
                </span>
              )}
            </div>
          </RecorderPanel>
        </div>

        {identifyResult && (
          <div className="mt-4 space-y-3 rounded-md border border-[var(--border)] bg-[var(--surface-container-low)] p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-body-lg font-medium text-[var(--text-primary)]">
                {identifyResult.match
                  ? `最像：${identifyResult.display_name}`
                  : '未匹配到已注册声纹'}
              </span>
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-label-sm font-semibold',
                  identifyResult.match
                    ? 'bg-[var(--success)]/15 text-[var(--success)]'
                    : 'bg-[var(--warning)]/15 text-[var(--warning)]',
                )}
              >
                阈值 {identifyResult.threshold}
              </span>
            </div>
            <ScoreBar
              score={identifyResult.score}
              threshold={identifyResult.threshold}
            />
            <div className="space-y-1.5">
              {(identifyResult.candidates || []).map((candidate) => (
                <div
                  key={candidate.person_id}
                  className="flex items-center justify-between gap-2 text-label-sm"
                >
                  <button
                    type="button"
                    onClick={() =>
                      selectPerson({
                        name: candidate.person_id,
                        displayName: candidate.display_name,
                      })
                    }
                    className="truncate text-left text-[var(--text-primary)] hover:text-[var(--accent)]"
                  >
                    {candidate.display_name}
                    <span className="ml-1 text-[var(--text-tertiary)]">
                      people/{candidate.person_id}
                    </span>
                  </button>
                  <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">
                    {candidate.score.toFixed(3)}
                  </span>
                </div>
              ))}
            </div>
            <p className="text-label-sm text-[var(--text-tertiary)]">
              这段 {identifyResult.duration_sec}
              s。识别结果只是建议，不会自动写参会人。
            </p>
          </div>
        )}
      </section>

      <section className={sectionCls}>
        <div className="flex items-center justify-between">
          <h2 className="text-title-md font-semibold text-[var(--text-primary)]">
            已注册
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => mutate()}
            disabled={isLoading}
          >
            <Loader2
              className={cn('h-3.5 w-3.5', isLoading && 'animate-spin')}
            />
            刷新
          </Button>
        </div>
        {isLoading ? (
          <p className="mt-3 text-body-md text-[var(--text-tertiary)]">
            读取中…
          </p>
        ) : speakers.length === 0 ? (
          <p className="mt-3 text-body-md text-[var(--text-tertiary)]">
            还没有声纹。
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-[var(--border)]">
            {speakers.map((speaker) => {
              const personId = speaker.person_id || speaker.name;
              const displayName = speaker.display_name || personId;
              return (
                <li key={personId} className="flex items-center gap-3 py-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      selectPerson({ name: personId, displayName })
                    }
                    className="min-w-0 flex-1 text-left"
                  >
                    <span className="block truncate text-body-lg font-medium text-[var(--text-primary)]">
                      {displayName}
                    </span>
                    <span className="block text-label-sm text-[var(--text-tertiary)]">
                      people/{personId} · {speaker.samples} 段 · 更新于{' '}
                      {(speaker.updated_at || '').slice(0, 16)}
                    </span>
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onDelete(speaker)}
                    disabled={busy === 'delete'}
                    title={`删除 ${displayName}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
