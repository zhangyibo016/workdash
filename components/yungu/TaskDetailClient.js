'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import AssignmentChat from '@/components/yungu/AssignmentChat';
import sanitizeRequirementHtml from '@/lib/yungu/sanitizeRequirementHtml';
import {
  isImage,
  previewsAsPdf,
} from '@/lib/hermes/attachmentTypes';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { ArrowLeft, Columns2, Square } from 'lucide-react';
import { slideOutAndGo } from '@/lib/navSlide';
import taskStatus, { taskExpiry } from '@/lib/yungu/taskStatus';
import { useSidebarCollapsed } from '@/components/layout/MobileNavContext';

// What the extract endpoint can read comes from the shared allowlist, not from
// a hand-written regex here. The two used to disagree by 31 formats, and the
// client was the stricter one: .pptx, .odt, .html, .tsv and friends were
// refused BEFORE download, so Hermes was told to ask for a manual paste of
// files we could already read. Anything still outside the list (mp4, mp3, zip…)
// is named in the prompt but not read, so the user learns why instead of the
// send failing.

function fmtDateTime(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function extOf(name) {
  return (
    String(name || '')
      .split('.')
      .pop()
      ?.toLowerCase() || ''
  );
}

/**
 * 作业要求原文。
 *
 * 原来是塞进 sandbox iframe 渲染的（无 allow-scripts，脚本失效），代价是原文自带
 * 一整套浅色样式 —— 在纯黑界面中间就是一大块白，反复调 CSS 也压不下去。
 * 现在改成消毒后直接渲染进页面，文字直接继承应用的深色主题。
 *
 * 消毒交给 lib/yungu/sanitizeRequirementHtml：老师写的 HTML 属于外部内容，
 * 不能裸 dangerouslySetInnerHTML。顺带把内联 style 丢掉，原文里那些 background
 * 和彩色字正是白块的来源。
 *
 * 高度用 max-height + 折叠：直接渲染后父页面能读到真实高度，但长 brief 仍然
 * 折叠到固定高度，免得把下面的附件挤出视口。
 */
function RequirementBody({ html }) {
  // 默认展开：这道题的要求是来这里的主因，藏在一层「展开全文」后面等于让
  // 每次先多点一次。收起留给要求特别长、只想看附件列表的时候。
  const [expanded, setExpanded] = useState(true);
  const safe = useMemo(() => sanitizeRequirementHtml(html), [html]);
  // React 19 比较的是 dangerouslySetInnerHTML 这个 *对象*，不是它里面的 __html
  // 字符串：每次渲染新建一个 { __html } 字面量都会被当成「属性变了」，于是
  // `div.innerHTML = safe` 重写一遍。父组件每 20 秒更新一次 now（状态徽章要
  // 跟着走），这条重写就会每 20 秒把要求正文整个拆了重建——里面的 <img> 也随之
  // 重新请求/解码，看起来就是间歇性闪烁。对象本身一起 memo，safe 不变就彻底
  // 不碰 DOM。
  const innerHtml = useMemo(() => ({ __html: safe }), [safe]);
  const empty =
    !html ||
    !String(html)
      .replace(/<[^>]*>/g, '')
      .trim();

  return (
    <div className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--surface-card)]">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2">
        <h2 className="text-title-md font-semibold text-[var(--text-primary)]">
          作业要求
        </h2>
        {empty ? null : (
          <div className="flex items-center gap-2">
            <span className="text-label-sm text-[var(--text-tertiary)]">
              已过滤样式与脚本
            </span>
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="rounded-md border border-[var(--border)] px-2.5 py-1 text-label-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
            >
              {expanded ? '收起' : '展开全文'}
            </button>
          </div>
        )}
      </div>
      {empty ? (
        <p className="px-4 py-6 text-body-lg text-[var(--text-tertiary)]">
          （这条作业没有文字要求）
        </p>
      ) : (
        <div
          className={`requirement-body px-4 py-4 ${
            expanded ? 'max-h-none' : 'max-h-[26rem] overflow-hidden'
          }`}
          dangerouslySetInnerHTML={innerHtml}
        />
      )}
    </div>
  );
}

function AttachmentRow({ file, taskTitle, submittedFor }) {
  // `type: 'link'` entries are embeds (bilibili iframes and the like), not
  // files: they carry an absolute URL and no proxyable id.
  const isLink = file.type === 'link' || !file.id;
  // Files the student uploaded are not in the local snapshot, so the proxy needs
  // to be told which submission to resolve the id against.
  const base = isLink
    ? file.url
    : `/api/yungu/attachment/${file.id}` +
      (submittedFor ? `?submitted=${encodeURIComponent(submittedFor)}` : '');
  // Two endpoints for the same id: preview renders inline, original is what you
  // actually keep. The proxy picks the upstream from `variant`, so preview /
  // fullscreen use the bare href and only 下载 asks for the original bytes.
  const href = base;
  const downloadHref = isLink
    ? base
    : `${base}${base.includes('?') ? '&' : '?'}variant=original`;
  const ext = isLink ? 'link' : extOf(file.name);
  const [preview, setPreview] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  // Documents arrive pre-converted to PDF, so the same iframe serves a real .pdf
  // and a .pages/.docx. Images are the only thing rendered natively.
  const asPdf = !isLink && previewsAsPdf(ext);
  const previewable = !isLink && (asPdf || isImage(ext));

  return (
    <li className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)]">
      <div className="flex flex-wrap items-center gap-3 px-3.5 py-2.5">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[var(--bg-elevated)] text-label-sm font-semibold uppercase text-[var(--text-secondary)]">
          {ext.slice(0, 4) || 'file'}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-lg font-medium text-[var(--text-primary)]">
            {file.name}
          </span>
          <span className="block truncate text-label-sm text-[var(--text-tertiary)]">
            {taskTitle}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {asPdf && !fullscreen && (
            <button
              type="button"
              onClick={() => setPreview((v) => !v)}
              className="rounded-md border border-[var(--border)] px-2.5 py-1 text-label-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
            >
              {preview ? '收起' : '预览'}
            </button>
          )}
          {previewable && (
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              className="rounded-md border border-[var(--border)] px-2.5 py-1 text-label-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
            >
              全屏
            </button>
          )}
          {isLink ? (
            // 外链（bilibili 之类）没有可靠文件名，也不该被浏览器接管下载。
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="rounded-md border border-[var(--border)] px-2.5 py-1 text-label-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
            >
              打开
            </a>
          ) : (
            // `download` 让浏览器直接存盘，不弹「另存为」，文件落到浏览器自己的
            // 下载目录（macOS 上就是 ~/Downloads）。它只对同源地址生效，所以这里
            // 正好能用我们自己的 /api/yungu/attachment 代理。
            //
            // `variant=original` 让代理去取未转换的原件：不加这个参数拿到的会是
            // 云谷转出来的 PDF，存成 .pages 之后系统打不开。
            // `download` 不能写死文件名：浏览器会用它覆盖服务端的
            // Content-Disposition，而预览副本（PDF）必须按真实字节叫 .pdf。
            // 空值 = 用服务端给的名字，下载入口（variant=original）那边一定是
            // attachment，不会变成页面内打开。
            <a
              href={downloadHref}
              className="rounded-md border border-[var(--border)] px-2.5 py-1 text-label-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
            >
              下载
            </a>
          )}
        </span>
      </div>
      {preview && asPdf && (
        <iframe
          title={file.name}
          src={href}
          className="h-[30rem] w-full border-t border-[var(--border)]"
        />
      )}
      {fullscreen && (
        <FullscreenPreview
          file={file}
          href={href}
          onClose={() => setFullscreen(false)}
        />
      )}
    </li>
  );
}

/**
 * 附件全屏预览：固定盖住整个视口（z-80，压在侧栏/弹层之上）。图片用
 * contain 铺满黑底，文档（PDF，以及被预览接口转成 PDF 的 pages/docx 等）用
 * iframe 整页读；Esc、点背景、点 × 都能关，开了之后锁页面滚动。入口由
 * AttachmentRow 判断（图片或可转 PDF 的文档）。
 */
function FullscreenPreview({ file, href, onClose }) {
  const asPdf = previewsAsPdf(extOf(file.name));

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[80] flex flex-col bg-black/95"
      role="dialog"
      aria-modal="true"
      aria-label={file.name}
      onClick={onClose}
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
        <span className="min-w-0 truncate text-body-lg font-medium text-white">
          {file.name}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭全屏预览"
          className="shrink-0 rounded-md px-2.5 py-1 text-body-lg leading-none text-white/70 transition-colors hover:bg-white/10 hover:text-white"
        >
          ×
        </button>
      </div>
      <div className="flex min-h-0 w-full flex-1 items-center justify-center p-4">
        {asPdf ? (
          <iframe
            title={file.name}
            src={href}
            className="h-full w-full rounded-md border-0 bg-white"
          />
        ) : (
          <div
            className="h-full w-full bg-contain bg-center bg-no-repeat"
            style={{ backgroundImage: `url("${href}")` }}
            title={file.name}
          />
        )}
      </div>
    </div>
  );
}

export default function TaskDetailClient({ taskPublishId }) {
  const [state, setState] = useState({
    loading: true,
    data: null,
    error: null,
  });
  const [now, setNow] = useState(null);
  // 徽章要按真实截至时间归「即将截止/已逾期」；服务端首帧没有「此刻」，
  // 挂载后再取。dateNow 在渲染期被 react-compiler 禁用，走 state + 20s 对齐。
  useEffect(() => {
    const sync = () => setNow(new Date());
    sync();
    const timer = setInterval(sync, 20000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setState({ loading: true, data: null, error: null });
    fetch(`/api/yungu/task/${taskPublishId}`, { cache: 'no-store' })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          setState({
            loading: false,
            data: null,
            error: json.message || `HTTP ${res.status}`,
          });
        } else {
          setState({ loading: false, data: json, error: null });
        }
      })
      .catch((err) => {
        if (!cancelled)
          setState({ loading: false, data: null, error: err.message });
      });
    return () => {
      cancelled = true;
    };
  }, [taskPublishId]);

  const task = state.data?.task ?? null;

  // 已提交的附件。平台没有把这个字段塞在作业列表里，只有
  // /api/getTaskResult 带 taskPublishId 才能拿到 fileList（提交页也是靠它回填
  // 已有附件的），所以单独拉一次。待修改的作业最需要它：得对照上次交了什么
  // 才知道要改哪里，而作业要求里的附件是老师发的，两边不能混。
  const [submitted, setSubmitted] = useState({
    loading: true,
    files: [],
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setSubmitted({ loading: true, files: [], error: null });
    fetch(`/api/yungu/task/${encodeURIComponent(taskPublishId)}/submission`, {
      cache: 'no-store',
    })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          setSubmitted({
            loading: false,
            files: [],
            error: json.message || `HTTP ${res.status}`,
          });
        } else {
          setSubmitted({
            loading: false,
            files: Array.isArray(json.files) ? json.files : [],
            error: null,
          });
        }
      })
      .catch((err) => {
        if (!cancelled)
          setSubmitted({ loading: false, files: [], error: err.message });
      });
    return () => {
      cancelled = true;
    };
  }, [taskPublishId]);

  const submittedFiles = submitted.files;
  const submitState = submitted.loading
    ? 'loading'
    : submitted.error
      ? 'error'
      : 'done';
  const submitError = submitted.error;

  // 专注模式：把右侧问答从 21rem/24rem 的定宽侧栏放开成 flex-1，和左侧
  // 作业要求对半分，两边并排一起看 —— 不遮罩、不藏作业，只是让问答多拿
  // 一半宽度，长答案一行能放更多字，完整推导过程也不用挤在一根细栏里滚。
  const [focusChat, setFocusChat] = useState(false);

  // 进入专注时顺手把站点侧栏折成图标条（168px → 72px），把省下的宽度让给
  // 两栏；退出专注只恢复「自己折的」那一下，用户手动折/展不受影响。离开本
  // 页时若还开着专注，也把侧栏还原，免得下一屏无端变窄。
  const { collapsed, setCollapsed } = useSidebarCollapsed();
  const selfCollapsed = useRef(false);
  const toggleFocus = useCallback(() => {
    const next = !focusChat;
    if (next) {
      selfCollapsed.current = !collapsed;
      if (!collapsed) setCollapsed(true);
    } else if (selfCollapsed.current) {
      selfCollapsed.current = false;
      setCollapsed(false);
    }
    setFocusChat(next);
  }, [focusChat, collapsed, setCollapsed]);

  useEffect(() => {
    return () => {
      if (selfCollapsed.current) setCollapsed(false);
    };
  }, [setCollapsed]);

  // 离开本页（返回/去提交）先整页左滑出再跳转；进入本页从右侧滑入。
  const router = useRouter();
  const leave = useCallback(
    (event, href) => slideOutAndGo(event, router, href),
    [router],
  );

  const statusStyle = task
    ? taskStatus(task, now == null ? null : now.getTime())
    : {
        label: '',
        box: 'color-mix(in srgb, var(--text-secondary) 12%, transparent)',
        text: 'var(--text-secondary)',
      };

  // null for 未交 / 待修改, and for settled work outside the 10-day window.
  const expiry = task
    ? taskExpiry(
        task,
        state.data?.retentionDays ?? null,
        now?.getTime() ?? null,
      )
    : null;

  return (
    <div
      data-page="yungu-task"
      className="animate-slide-in-right -mt-2 flex min-h-[calc(100dvh-var(--header-height)-var(--space-8))] flex-col gap-5 lg:flex-row lg:gap-6"
    >
      {/* 左：作业主页 —— 标题、要求全文、附件。专注模式下不隐藏：右侧问 Hermes
          从 21rem/24rem 的定宽放开成等宽，两栏对半分。 */}
      <div className="flex min-w-0 flex-1 flex-col gap-5">
        <div className="flex flex-wrap items-center gap-2">
          {/* 原来是纯文字链接：0.75rem、无内边距、无边框，点击热区只有
              几个字那么高，在触屏上基本点不中，也看不出是个可点的控件。
              改成 h-9 的 ghost 控件：靠尺寸和 hover 底色表明可点，但不画边框，
              免得跟下面真正的操作按钮抢注意力。 */}
          <Link
            href="/yungu"
            onClick={(e) => leave(e, '/yungu')}
            className="inline-flex h-9 items-center gap-2 rounded-lg px-2 text-label-md font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-container-high)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]"
          >
            <ArrowLeft size={16} className="shrink-0" aria-hidden="true" />
            返回云谷小课堂
          </Link>
        </div>

        {state.loading && (
          <p className="text-body-lg text-[var(--text-secondary)]">加载中…</p>
        )}

        {state.error && (
          <div className="rounded-lg border border-[var(--error)]/30 bg-[var(--error)]/10 px-4 py-3.5 text-body-md leading-relaxed text-[var(--error-strong)]">
            {state.error}
            <Link
              href="/yungu"
              onClick={(e) => leave(e, '/yungu')}
              className="ml-2 underline"
            >
              返回列表
            </Link>
          </div>
        )}

        {task && (
          <>
            <header>
              {/* 标题行：左边标题+状态徽章自然换行，右边「去提交」常驻最右。
                  用 items-start 而不是 items-center：标题两行时按钮跟第一行
                  对齐，看起来是「标题的工具」而不是「元信息的一项」。 */}
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-[length:var(--headline-sm)] font-semibold leading-snug tracking-tight">
                      {task.title}
                    </h1>
                    <span
                      className="rounded-full px-2 py-0.5 text-label-sm font-medium"
                      style={{
                        background: statusStyle.box,
                        color: statusStyle.text,
                      }}
                    >
                      {statusStyle.label}
                    </span>
                  </div>
                  <p className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-label-md text-[var(--text-secondary)]">
                    <span>{task.courseName}</span>
                    <span className="tabular-nums">截止 {task.deadline}</span>
                    <span className="tabular-nums">
                      发布 {task.publishTime}
                    </span>
                    {task.publishTimeMillis && (
                      <span className="tabular-nums">
                        时间 {fmtDateTime(task.publishTimeMillis)}
                      </span>
                    )}
                    <span className="tabular-nums">
                      ID {task.taskPublishId}
                    </span>
                    {/* Only shows up in the last 10 days before the local record is
                        pruned, so a long-finished assignment stays quiet. */}
                    {expiry && (
                      <span
                        title={`本地会在最后一次提交满 ${state.data.retentionDays} 天后删除这条记录，云谷上的原件不受影响`}
                        className="inline-flex items-center gap-1.5 rounded-md border border-[var(--warning)]/40 bg-[var(--warning)]/10 px-2 py-0.5 font-medium text-[var(--warning)]"
                      >
                        <svg
                          aria-hidden
                          viewBox="0 0 16 16"
                          className="h-3 w-3 shrink-0"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <circle cx="8" cy="8" r="6.25" />
                          <path d="M8 4.5V8l2.25 1.75" />
                        </svg>
                        {expiry.label}
                      </span>
                    )}
                  </p>
                </div>
                {/* 「去提交」：看要求和问 Hermes 都在这一屏里，顺手跳去提交，
                    不用回列表再点一次。走 URL 深链，/yungu 挂载后自己落到提交
                    页并预填 taskId。
                    用 Link 而不是 Button：Button 固定渲染 <button>，要触发
                    跳转就得 preventDefault + router.push，那样中键/右键复制
                    链接、在新标签页打开全都没了。类名与 Button secondary/sm 对齐。 */}
                <Link
                  href={`/yungu?tab=submit&taskId=${task.taskPublishId}`}
                  onClick={(e) =>
                    leave(e, `/yungu?tab=submit&taskId=${task.taskPublishId}`)
                  }
                  className="inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-lg bg-[var(--surface-container-low)] px-3 text-xs font-medium text-[var(--text-primary)] transition-all hover:bg-[var(--surface-container-high)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                >
                  去提交
                </Link>
              </div>
            </header>

            <RequirementBody html={task.taskDescription} />

            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h2 className="text-title-md font-semibold text-[var(--text-primary)]">
                  附件
                  <span className="ml-1.5 text-label-md font-normal text-[var(--text-secondary)]">
                    {task.attachments.length} 个
                  </span>
                </h2>
              </div>
              {task.attachments.length === 0 ? (
                <p className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-8 text-center text-body-lg text-[var(--text-secondary)]">
                  这条作业没有附件。
                </p>
              ) : (
                <ul className="space-y-2">
                  {task.attachments.map((a) => (
                    <AttachmentRow key={a.id} file={a} taskTitle={task.title} />
                  ))}
                </ul>
              )}
            </section>

            {/* 我提交的附件：和上面老师布置的附件是两回事，必须分开一行。
                待修改的作业尤其需要——你得对照自己上次交了什么，才能改。 */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h2 className="text-title-md font-semibold text-[var(--text-primary)]">
                  我提交的附件
                  <span className="ml-1.5 text-label-md font-normal text-[var(--text-secondary)]">
                    {submittedFiles.length} 个
                  </span>
                </h2>
              </div>
              {submitState === 'loading' ? (
                <p className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-8 text-center text-body-lg text-[var(--text-secondary)]">
                  正在读取提交记录…
                </p>
              ) : submittedFiles.length === 0 ? (
                <p className="rounded-lg border border-[var(--border)] bg-[var(--surface-card)] px-4 py-8 text-center text-body-lg text-[var(--text-secondary)]">
                  {submitState === 'error'
                    ? `读取提交记录失败：${submitError || '未知错误'}`
                    : '你还没有为这条作业提交过附件。'}
                </p>
              ) : (
                <ul className="space-y-2">
                  {submittedFiles.map((f) => (
                    <AttachmentRow
                      key={`submitted-${f.id}`}
                      file={f}
                      taskTitle={task.title}
                      submittedFor={task.taskPublishId}
                    />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>

      {/* 右：问 Hermes。默认贴着右侧的定宽侧栏（21rem/24rem），跟随滚动始终
          可见；专注模式下把定宽放开成 lg:flex-1，与左侧作业要求对半分。 */}
      <aside
        className={cn(
          'flex w-full shrink-0 flex-col lg:sticky lg:top-[calc(var(--header-height)+var(--space-8))] lg:h-[calc(100dvh-var(--header-height)-var(--space-8)*2)]',
          focusChat ? 'lg:min-w-0 lg:flex-1' : 'lg:w-[21rem] xl:w-[24rem]',
        )}
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] pb-2">
          <h2 className="min-w-0 truncate text-title-md font-semibold text-[var(--text-primary)]">
            问 Hermes
          </h2>
          <Button
            size="sm"
            variant="ghost"
            onClick={toggleFocus}
            title={
              focusChat
                ? '退出专注：问 Hermes 收回右侧定宽侧栏，侧栏展开'
                : '专注：作业要求与问 Hermes 各占一半，侧栏自动收起'
            }
          >
            {focusChat ? <Columns2 size={16} /> : <Square size={16} />}
            {focusChat ? '还原' : '专注'}
          </Button>
        </div>
        <div className="mt-2 min-h-[32rem] flex-1 overflow-hidden lg:min-h-0">
          {/* key：同一条动态路由上换作业时 App Router 会复用组件实例，
              AssignmentChat 的 boundRef 一旦为 true 就不再重绑会话，结果新
              作业的「问 Hermes」里显示上一条作业的对话。按作业 id 强制重挂。 */}
          {task ? (
            <AssignmentChat key={task.taskPublishId} task={task} />
          ) : null}
        </div>
      </aside>
    </div>
  );
}
