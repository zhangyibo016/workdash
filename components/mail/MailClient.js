'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import {
  Inbox,
  Mail,
  MailOpen,
  Paperclip,
  Pencil,
  RefreshCw,
  Search,
  Send,
  Star,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { fetchJson } from '@/lib/fetcher';
import { cn } from '@/lib/utils';

const REFRESH_MS = 30000;

function useMediaQuery(query) {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

function fmtDate(value) {
  if (!value) return '';
  const d = new Date(value);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

function fmtFull(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function personLabel(list) {
  if (!list?.length) return '(未知)';
  return list
    .map((p) =>
      p.name && p.email ? `${p.name} <${p.email}>` : p.name || p.email || '',
    )
    .filter(Boolean)
    .join(', ');
}

function senderLabel(m) {
  if (!m.from?.email && !m.from?.name) return '(未知发件人)';
  return m.from.name || m.from.email;
}

const IFRAME_STYLE = `
  body { margin: 0; padding: 10px 12px; font: 14px/1.65 -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif; color: #1a1c1e; word-break: break-word; background: #fff; }
  img { max-width: 100%; height: auto; }
  a { color: #2f6fdd; }
  table { max-width: 100%; }
`;

function AttachmentLinks({ message, onPreview }) {
  if (!message.attachments?.length) return null;
  return (
    <div className="flex flex-wrap gap-2 border-t border-[var(--border)] px-4 py-2.5">
      {message.attachments.map((a, i) => {
        const isImage = /^image\//.test(a.contentType);
        const isPdf = /^application\/pdf$/.test(a.contentType);
        const previewable = isImage || isPdf;
        const href = `/api/mail/attachments/${message.id}?name=${encodeURIComponent(a.filename)}`;
        return (
          <a
            key={`${a.filename}-${i}`}
            href={href}
            onClick={(e) => {
              if (!previewable) return;
              e.preventDefault();
              onPreview({
                kind: isImage ? 'image' : 'pdf',
                url: `${href}&view=1`,
                name: a.filename,
              });
            }}
            className={cn(
              'flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-container-low)] px-2.5 py-1',
              'text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)]',
              previewable && 'cursor-zoom-in',
            )}
            title={previewable ? `预览 ${a.filename}` : `下载 ${a.filename}`}
          >
            <Paperclip size={12} />
            <span className="max-w-[180px] truncate">{a.filename}</span>
            <span className="text-[var(--text-muted)]">
              {a.size > 1024 * 1024
                ? `${(a.size / 1024 / 1024).toFixed(1)}M`
                : `${Math.max(1, Math.round(a.size / 1024))}K`}
            </span>
          </a>
        );
      })}
    </div>
  );
}

function MessageBody({ message }) {
  if (message.bodyMissing) {
    return (
      <div className="px-4 py-3 text-xs text-[var(--text-muted)]">
        正文尚未缓存，打开此线程时会自动从服务器补取。
      </div>
    );
  }
  if (message.bodyHtml) {
    // srcdoc iframe 继承父文档 base：服务端改写成的相对 cid 图 URL（见
    // lib/mail/serialize.js 的 inlineCidImages）会解析到本站同源 API。
    const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><base href="/" target="_blank"><style>${IFRAME_STYLE}</style></head><body>${message.bodyHtml}</body></html>`;
    return (
      <iframe
        title={message.subject || 'email'}
        sandbox=""
        srcDoc={srcDoc}
        className="min-h-[140px] w-full border-0 bg-white"
        onLoad={(e) => {
          // sandbox="" 禁脚本但同文档高度只能静态估：内容增长后按需再撑高。
          try {
            const doc = e.currentTarget.contentDocument;
            if (doc)
              e.currentTarget.style.height = `${Math.min(4200, doc.body.scrollHeight + 24)}px`;
          } catch {
            e.currentTarget.style.height = '480px';
          }
        }}
      />
    );
  }
  if (message.bodyText) {
    return (
      <pre className="max-h-[520px] overflow-auto whitespace-pre-wrap px-4 py-3 text-[13px] leading-relaxed text-[var(--text-primary)]">
        {message.bodyText}
      </pre>
    );
  }
  return (
    <div className="px-4 py-3 text-xs text-[var(--text-muted)]">（无正文）</div>
  );
}

export default function MailClient() {
  const isMobile = useMediaQuery('(max-width: 900px)');
  const [tab, setTab] = useState('inbox');
  const [query, setQuery] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [starredOnly, setStarredOnly] = useState(false);
  const [selectedKey, setSelectedKey] = useState(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [preview, setPreview] = useState(null); // {kind:'pdf'|'image', url, name}
  const [compose, setCompose] = useState({ to: '', subject: '', text: '' });
  const [composeBusy, setComposeBusy] = useState(false);
  const [composeError, setComposeError] = useState(null);
  const [notice, setNotice] = useState(null);

  const summary = useSWR('/api/mail/summary', fetchJson, {
    refreshInterval: REFRESH_MS,
  });
  const sentPath = useMemo(() => {
    const rows = summary.data?.folders || [];
    const sent = rows.find(
      (r) =>
        /sent|已发送/i.test(r.folder) && r.folder.toUpperCase() !== 'INBOX',
    );
    return sent ? sent.folder : null;
  }, [summary.data]);

  const folderParam = tab === 'sent' ? sentPath || '' : 'INBOX';
  const threadsUrl = useMemo(() => {
    const sp = new URLSearchParams();
    if (folderParam) sp.set('folder', folderParam);
    if (unreadOnly) sp.set('unread', '1');
    if (starredOnly) sp.set('starred', '1');
    if (appliedQuery) sp.set('q', appliedQuery);
    sp.set('limit', '60');
    return `/api/mail/threads?${sp.toString()}`;
  }, [folderParam, unreadOnly, starredOnly, appliedQuery]);

  const threads = useSWR(threadsUrl, fetchJson, {
    refreshInterval: REFRESH_MS,
  });
  const messages = useSWR(
    selectedKey ? `/api/mail/threads/${encodeURIComponent(selectedKey)}` : null,
    fetchJson,
    {
      keepPreviousData: true,
    },
  );

  const markUnseenRead = useCallback(
    async (list) => {
      const ids = (list || []).filter((m) => m.unread).map((m) => m.id);
      if (!ids.length) return;
      try {
        await fetchJson('/api/mail/flags', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids, unread: false }),
        });
        threads.mutate();
        summary.mutate();
      } catch (error) {
        setNotice(`标记已读失败: ${error.message}`);
      }
    },
    [threads, summary],
  );

  useEffect(() => {
    if (selectedKey && messages.data?.messages)
      markUnseenRead(messages.data.messages);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, messages.data]);

  const toggleStar = useCallback(
    async (message) => {
      try {
        await fetchJson('/api/mail/flags', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids: [message.id],
            starred: !message.starred,
          }),
        });
        threads.mutate();
        messages.mutate();
      } catch (error) {
        setNotice(`星标失败: ${error.message}`);
      }
    },
    [threads, messages],
  );

  const sendMail = useCallback(async () => {
    const to = compose.to
      .split(/[,;；，]/)
      .map((x) => x.trim())
      .filter(Boolean);
    if (!to.length) {
      setComposeError('请填写收件人');
      return;
    }
    setComposeBusy(true);
    setComposeError(null);
    try {
      await fetchJson('/api/mail/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to,
          subject: compose.subject,
          text: compose.text,
        }),
      });
      setComposeOpen(false);
      setCompose({ to: '', subject: '', text: '' });
      setNotice('已发送');
      setTimeout(() => setNotice(null), 4000);
      summary.mutate();
      threads.mutate();
    } catch (error) {
      setComposeError(error.message);
    } finally {
      setComposeBusy(false);
    }
  }, [compose, summary, threads]);

  if (summary.data && summary.data.configured === false) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <Mail size={40} className="text-[var(--text-muted)]" />
        <div className="text-base font-semibold text-[var(--text-primary)]">
          邮箱未配置
        </div>
        <p className="max-w-md text-sm text-[var(--text-muted)]">
          在 .env 中设置 MAIL_ACCOUNT 与 MAIL_PASSWORD_FILE，并启动 mail-bridge
          采集器后即可在此浏览云谷邮箱。
        </p>
      </div>
    );
  }

  const threadList = threads.data?.threads || [];
  const listRows = messages.data?.messages || [];
  const showSidebar = !isMobile || !selectedKey;
  const inboxUnread =
    (summary.data?.folders || []).find(
      (f) => f.folder.toUpperCase() === 'INBOX',
    )?.unread ?? 0;

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {showSidebar ? (
        <aside
          className={cn(
            'flex min-h-0 min-w-0 flex-col border-r border-[var(--border)] bg-[var(--surface-container-low)]',
            showSidebar && !isMobile ? 'w-[380px] shrink-0' : 'flex-1',
          )}
        >
          <div className="flex items-center gap-1 border-b border-[var(--border)] px-3 py-2">
            <button
              onClick={() => {
                setTab('inbox');
                setSelectedKey(null);
              }}
              className={cn(
                'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium',
                tab === 'inbox'
                  ? 'bg-[var(--surface-container-highest)] text-[var(--text-primary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
              )}
            >
              <Inbox size={13} /> 收件箱
              {inboxUnread > 0 ? (
                <span className="ml-1 rounded-full bg-[var(--accent,#2f6fdd)] px-1.5 py-0.5 text-[10px] leading-none text-white">
                  {inboxUnread}
                </span>
              ) : null}
            </button>
            {sentPath ? (
              <button
                onClick={() => {
                  setTab('sent');
                  setSelectedKey(null);
                }}
                className={cn(
                  'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium',
                  tab === 'sent'
                    ? 'bg-[var(--surface-container-highest)] text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
                )}
              >
                <Send size={12} /> 已发送
              </button>
            ) : null}
            <div className="flex-1" />
            <Button
              size="icon"
              variant="ghost"
              title="刷新"
              onClick={() => {
                threads.mutate();
                summary.mutate();
                messages.mutate();
              }}
            >
              <RefreshCw size={14} />
            </Button>
            <Button
              size="sm"
              variant="default"
              className="gap-1.5"
              onClick={() => setComposeOpen(true)}
            >
              <Pencil size={13} /> 写邮件
            </Button>
          </div>

          <form
            className="flex items-center gap-2 border-b border-[var(--border)] px-3 py-2"
            onSubmit={(e) => {
              e.preventDefault();
              setAppliedQuery(query.trim());
              setSelectedKey(null);
            }}
          >
            <Search size={14} className="shrink-0 text-[var(--text-muted)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索主题 / 发件人 / 正文"
              className="min-w-0 flex-1 border-0 bg-transparent text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
            />
            <button
              type="button"
              onClick={() => {
                setUnreadOnly((v) => !v);
                setSelectedKey(null);
              }}
              className={cn(
                'rounded-md px-2 py-1 text-[11px] font-medium',
                unreadOnly
                  ? 'bg-[var(--surface-container-highest)] text-[var(--text-primary)]'
                  : 'text-[var(--text-muted)]',
              )}
              title="只看未读"
            >
              未读
            </button>
            <button
              type="button"
              onClick={() => {
                setStarredOnly((v) => !v);
                setSelectedKey(null);
              }}
              className={cn(
                'rounded-md px-2 py-1 text-[11px] font-medium',
                starredOnly
                  ? 'bg-[var(--surface-container-highest)] text-[var(--text-primary)]'
                  : 'text-[var(--text-muted)]',
              )}
              title="只看星标"
            >
              <Star size={11} className="inline" />
            </button>
          </form>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {threads.error ? (
              <div className="p-4 text-sm text-red-500">
                加载失败: {threads.error.message}
              </div>
            ) : null}
            {!threads.error && !threadList.length && !threads.isLoading ? (
              <div className="p-6 text-center text-sm text-[var(--text-muted)]">
                {appliedQuery || unreadOnly || starredOnly
                  ? '没有符合条件的邮件'
                  : '邮箱还是空的'}
              </div>
            ) : null}
            {threadList.map((t) => (
              <button
                key={t.threadKey || t.id}
                onClick={() => setSelectedKey(t.threadKey)}
                className={cn(
                  'block w-full border-b border-[var(--border)] px-3 py-2.5 text-left hover:bg-[var(--surface-container)]',
                  selectedKey === t.threadKey
                    ? 'bg-[var(--surface-container-high)]'
                    : 'bg-transparent',
                  t.unreadCount > 0 ? 'font-medium' : '',
                )}
              >
                <div className="flex items-center gap-2">
                  {t.unreadCount > 0 ? (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent,#2f6fdd)]" />
                  ) : (
                    <span className="h-1.5 w-1.5 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--text-primary)]">
                    {senderLabel(t)}
                  </span>
                  {t.starred ? (
                    <Star
                      size={12}
                      className="shrink-0 fill-amber-400 text-amber-400"
                    />
                  ) : null}
                  {t.hasAttachments ? (
                    <Paperclip
                      size={12}
                      className="shrink-0 text-[var(--text-muted)]"
                    />
                  ) : null}
                  <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                    {fmtDate(t.date)}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 pl-3.5">
                  <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text-secondary)]">
                    {t.subject || '(无主题)'}
                  </span>
                  {t.messageCount > 1 ? (
                    <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                      ·{t.messageCount}
                    </span>
                  ) : null}
                </div>
                <div className="mt-0.5 truncate pl-3.5 text-[11px] text-[var(--text-muted)]">
                  {t.snippet}
                </div>
              </button>
            ))}
          </div>
        </aside>
      ) : null}

      {!showSidebar || !isMobile ? (
        <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-container-lowest,#fff)]">
          {isMobile && selectedKey ? (
            <div className="flex items-center gap-2 border-b border-[var(--border)] px-3 py-2">
              <Button
                size="icon"
                variant="ghost"
                onClick={() => setSelectedKey(null)}
              >
                <X size={16} />
              </Button>
              <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                {(threadList.find((t) => t.threadKey === selectedKey) || {})
                  .subject || '会话'}
              </span>
            </div>
          ) : null}
          {!selectedKey ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-[var(--text-muted)]">
              <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[var(--surface-container-low)]">
                <MailOpen size={22} strokeWidth={1.6} />
              </div>
              <div className="text-sm font-medium text-[var(--text-secondary)]">
                选择一封邮件阅读
              </div>
              <p className="max-w-[17rem] text-xs leading-relaxed">
                左侧按时间列出会话，点开后在这里查看正文与附件。
              </p>
              {notice ? (
                <div className="text-xs text-emerald-600">{notice}</div>
              ) : null}
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto">
              {listRows.length ? (
                <div className="border-b border-[var(--border)] px-4 py-3">
                  <div className="text-[15px] font-semibold text-[var(--text-primary)]">
                    {listRows[listRows.length - 1].subject || '(无主题)'}
                  </div>
                  <div className="mt-0.5 text-xs text-[var(--text-muted)]">
                    {listRows.length} 封邮件 · {folderParam}
                  </div>
                </div>
              ) : null}
              {messages.error ? (
                <div className="p-4 text-sm text-red-500">
                  加载失败: {messages.error.message}
                </div>
              ) : null}
              {listRows.map((m) => (
                <article key={m.id} className="border-b border-[var(--border)]">
                  <header className="flex items-center gap-2 px-4 py-2.5">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-container-high)] text-xs font-semibold text-[var(--text-secondary)]">
                      {(m.from.name || m.from.email || '?')
                        .slice(0, 1)
                        .toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                        {m.from.name || m.from.email || '(未知)'}
                        <span className="ml-2 font-normal text-[var(--text-muted)]">
                          {m.from.email}
                        </span>
                      </div>
                      <div className="truncate text-[11px] text-[var(--text-muted)]">
                        发给 {personLabel(m.to)}
                        {m.cc?.length ? ` · 抄送 ${personLabel(m.cc)}` : ''}
                      </div>
                    </div>
                    <time
                      className="shrink-0 text-[11px] text-[var(--text-muted)]"
                      title={fmtFull(m.date)}
                    >
                      {fmtDate(m.date)}
                    </time>
                    <Button
                      size="icon"
                      variant="ghost"
                      title={m.starred ? '取消星标' : '加星标'}
                      onClick={() => toggleStar(m)}
                    >
                      <Star
                        size={14}
                        className={
                          m.starred
                            ? 'fill-amber-400 text-amber-400'
                            : 'text-[var(--text-muted)]'
                        }
                      />
                    </Button>
                  </header>
                  <MessageBody message={m} />
                  <AttachmentLinks message={m} onPreview={setPreview} />
                </article>
              ))}
              {!listRows.length && !messages.isLoading ? (
                <div className="p-6 text-sm text-[var(--text-muted)]">
                  未找到该会话的消息
                </div>
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      <Dialog
        open={!!preview}
        onClose={() => setPreview(null)}
        title={preview?.name || '预览'}
        size="lg"
        className="max-w-3xl"
        footer={
          preview ? (
            <a
              href={preview.url.replace('&view=1', '')}
              className="rounded-md bg-[var(--surface-container-high)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-container-highest)]"
            >
              下载原文件
            </a>
          ) : null
        }
      >
        {preview ? (
          preview.kind === 'image' ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={preview.url}
              alt={preview.name}
              className="max-h-[70vh] w-full bg-[var(--surface-container)] object-contain"
            />
          ) : (
            <iframe
              src={preview.url}
              title={preview.name}
              className="h-[70vh] w-full rounded border border-[var(--border)] bg-white"
            />
          )
        ) : null}
      </Dialog>

      <Dialog
        open={composeOpen}
        onClose={() => setComposeOpen(false)}
        title="写邮件"
        size="lg"
      >
        <div className="flex flex-col gap-3">
          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              收件人（逗号分隔）
            </label>
            <Input
              value={compose.to}
              onChange={(e) => setCompose({ ...compose, to: e.target.value })}
              placeholder="someone@example.com"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              主题
            </label>
            <Input
              value={compose.subject}
              onChange={(e) =>
                setCompose({ ...compose, subject: e.target.value })
              }
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              正文
            </label>
            <Textarea
              value={compose.text}
              onChange={(e) => setCompose({ ...compose, text: e.target.value })}
              rows={isMobile ? 6 : 12}
              className="font-sans"
            />
          </div>
          {composeError ? (
            <div className="text-xs text-red-500">{composeError}</div>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setComposeOpen(false)}>
              取消
            </Button>
            <Button onClick={sendMail} disabled={composeBusy}>
              {composeBusy ? '发送中…' : '发送'}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
