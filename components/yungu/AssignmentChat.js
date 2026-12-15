'use client';

/**
 * components/yungu/AssignmentChat.js — 作业页右侧的「问 Hermes」。
 *
 * 这不是 /chat 的副本：没有会话侧栏、没有 workspace 面板、没有钉钉标签，只有
 * 一条属于这条作业的对话 + 输入框。它存在的唯一理由：我打的那句问题，一定会
 * 连着这条作业的要求正文和附件正文一起出去，不需要我手动粘贴任何东西。
 *
 * 上下文的附法是「会话首条附全量，追问只发问题」：
 *   - 这条作业会话的第一条消息（或强制重附后的下一条）把整套材料装进围栏发出；
 *   - 之后的追问直接发问题本身 —— 会话历史里已经有材料了，每条都重发一遍
 *     要求正文和附件正文既拖慢发送也挤占窗口。材料有更新时点「重取附件」，
 *     下一条消息会重新带上全量上下文。
 *
 * 每次点发送做三件事：
 *   1) 并行准备 —— 取服务端拼好的作业上下文（lib/yungu/taskBrief.js）、把图片
 *      附件的原图取回来；
 *   2) 组装成一条消息 —— `<<<CTX>>> 纪律+作业信息+要求正文+附件清单+附件正文
 *      <<<END_CTX>>>` 在前，我打的问题在最后。材料在前、问题在后，模型读完参考
 *      材料之后一定看得到最终指令；
 *   3) 图片按 image.attach_bytes 走图像内容；我另外附的文件按原文件交给
 *      agent（file.attach），WorkDash 不再把它转成正文。
 *
 * 围栏里的内容在界面上整段剥掉：用户气泡只显示他自己打的字。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  Loader2,
  Paperclip,
  RefreshCw,
  Send,
  Square,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { isImeComposing } from '@/lib/ime';
import { useHermesChat } from '@/hooks/useHermesChat';
import { splitAttachments } from '@/lib/hermes/attachments';
import { groupTranscriptRows } from '@/lib/hermes/transcriptGrouper';
import MessageBubble from '@/components/hermes/MessageBubble';
import WorkTrace from '@/components/hermes/WorkTrace';
import PromptDialogs from '@/components/hermes/PromptDialogs';

/** 注入内容的围栏。界面上按它剥离，模型侧按它区分「材料」和「我的问题」。 */
export const CTX_OPEN = '<<<CTX>>>';
export const CTX_CLOSE = '<<<END_CTX>>>';

/** 随上下文一起发的图片限制：一条消息里塞十几张原图没有意义。 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_COUNT = 6;
const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

function sessionTitleOf(task) {
  return `云谷作业 #${task.taskPublishId} ${task.title}`.slice(0, 80);
}
function savedIdKey(taskPublishId) {
  return `yungu:hermes-session:${taskPublishId}`;
}
function readStored(key) {
  try {
    return window.localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}
function writeStored(key, value) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // 隐私模式下 localStorage 会抛；丢了记忆只是下次接不上同一条会话。
  }
}
function rowTitle(row) {
  return String(row?.title ?? row?.info?.title ?? '').trim();
}
function rowId(row) {
  return String(row?.session_id ?? row?.id ?? row?.stored_session_id ?? '');
}
function rowText(row) {
  const raw = row?.content ?? row?.text ?? row?.message ?? '';
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

/**
 * 是不是这条作业的会话。Hermes 会自己按内容起标题，改名也可能因为网关侧的 Host
 * 校验失败，所以不能只认完整标题：前缀 `云谷作业 #<id>` 就算数。
 */
function isTaskSession(title, taskPublishId) {
  const id = taskPublishId == null ? '' : String(taskPublishId).trim();
  if (!title || !id) return false;
  const prefix = `云谷作业 #${id}`;
  // 必须整体相等或后面紧跟空格：`云谷作业 #123` 也是 `云谷作业 #1234 …`
  // 的前缀，纯 startsWith 会把别的作业的会话认成自己的。
  return title === prefix || title.startsWith(`${prefix} `);
}

/**
 * 标题明确写着「这是另一条作业的会话」。用来否掉 localStorage 里可能留存的
 * 错误 session id（早期版本或手滑接错会话），否则那条会话会被一直拉进来显示。
 * 没有 `云谷作业 #` 前缀的标题（改名失败、Hermes 自己起的）不算，仍按 id 认。
 */
function isForeignTaskSession(title, taskPublishId) {
  const match = /^云谷作业 #(\d+)/.exec(String(title || ''));
  if (!match) return false;
  return match[1] !== String(taskPublishId ?? '').trim();
}

/**
 * 剥掉围栏里的注入内容，只留用户打的字。
 * 半截内容（只有开标记、还没收到闭标记）也要能处理：从开标记起整段藏掉。
 */
export function stripInjectedContext(content) {
  const text = String(content || '');
  if (!text.includes(CTX_OPEN) && !text.includes(CTX_CLOSE)) return text;
  // 正常形态：整段围栏连同内容去掉。
  const closed = text.replace(
    new RegExp(`${CTX_OPEN}[\\s\\S]*?${CTX_CLOSE}\\s*`, 'g'),
    '',
  );
  // 只剩开标记（内容被截断或正在流式拼）：从开标记开始全部丢掉。
  const start = closed.indexOf(CTX_OPEN);
  const visible = start === -1 ? closed : closed.slice(0, start);
  // 只剩闭标记的残余：也别让它漏进气泡。
  return visible.split(CTX_CLOSE).join('').trim();
}

/** 这条消息是否只有注入内容（历史上出现过纯上下文消息）。 */
function isContextOnly(content) {
  return (
    String(content || '').includes(CTX_OPEN) && !stripInjectedContext(content)
  );
}

/**
 * 组装最终消息：围栏里的材料在前，我的问题在最后。
 * @param {string} context 服务端拼好的上下文正文（不含围栏）
 * @param {string[]} missing 这次没能附上的作业图片名
 * @param {string} question 用户打的字
 */
function assemble(context, missing, question) {
  let body = context;
  if (missing.length > 0) {
    body += `\n【读取失败的文件】以下文件这次没读成功，你看不到内容：${missing.join(
      '、',
    )}。如果问题涉及它，请直接说我读不到，并让我重新提供，不要猜测其中内容。`;
  }
  return `${CTX_OPEN}\n${body}\n${CTX_CLOSE}\n\n${question}`;
}

/** 把一句话补进围栏内部（材料区），不让它跑到我的问题后面去。 */
function appendInsideFence(message, line) {
  const end = message.lastIndexOf(CTX_CLOSE);
  if (end === -1) return `${message}\n${line}`;
  return `${message.slice(0, end).trimEnd()}\n${line}\n${message.slice(end)}`;
}

/** 等 hook 的 state（异步 dispatch 之后）满足条件。 */
function waitFor(predicate, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, 50);
    };
    tick();
  });
}

/**
 * 一条图像内容的缓存键。扫描件按页取，同一个附件 id 会带好几个不同页码，
 * 只用 id 做键的话第 2 页会拿到第 1 页的图。
 */
function imageCacheKey(image) {
  return image.page
    ? `${String(image.id)}:p${String(image.page)}`
    : String(image.id);
}

/**
 * 取作业图片附件的原图字节，变成 sendMessage 认得的 File（它内部走
 * image.attach_bytes）。取不到不算错误：上下文里已经把这件事说清楚。
 * 带 `task=` 让代理只在属于这条作业的附件里放行（规格：不做开放代理）。
 *
 * `image.page` 是扫描件那份：服务端已经把这份 PDF 的该页渲染成 PNG（简报里
 * 的正文说明也写了「第 N 页已作为图片附上」），所以这里不带 `variant=original`
 * 而要带 `page=N`，取回来的是图，不是整份 PDF。
 */
async function fetchImageFiles(images = [], cacheMap, taskPublishId) {
  const picked = images.filter((image) => image?.id).slice(0, MAX_IMAGE_COUNT);
  const results = await Promise.allSettled(
    picked.map(async (image) => {
      const key = imageCacheKey(image);
      const cached = cacheMap.get(key);
      if (cached) return cached;
      const query = image.page
        ? `page=${encodeURIComponent(String(image.page))}`
        : 'variant=original';
      const res = await fetch(
        `/api/yungu/attachment/${encodeURIComponent(image.id)}?${query}&task=${encodeURIComponent(taskPublishId)}`,
        { cache: 'no-store' },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (!blob.size || blob.size > MAX_IMAGE_BYTES) {
        throw new Error(blob.size ? '过大' : '空文件');
      }
      const ext = String(image.name || '')
        .split('.')
        .pop()
        ?.toLowerCase();
      const type = blob.type || MIME_BY_EXT[ext] || 'image/png';
      if (!type.startsWith('image/')) throw new Error('不是图片');
      const baseName = image.name || `attachment-${image.id}`;
      // 渲染页的名字是「原名 第N页」，尾缀还带着 .pdf；补个 .png 让模型那边
      // 的「[User attached image: xxx]」不说谎
      const file = new File(
        [blob],
        image.page && !/\.png$/i.test(baseName) ? `${baseName}.png` : baseName,
        { type },
      );
      cacheMap.set(key, file);
      return file;
    }),
  );
  const files = [];
  const missing = [];
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') files.push(result.value);
    else missing.push(picked[index].name || String(picked[index].id));
  });
  return { files, missing };
}

export default function AssignmentChat({ task }) {
  const chat = useHermesChat();
  const { state } = chat;

  const [meta, setMeta] = useState(null);
  const [notice, setNotice] = useState(null); // 上下文获取状态/失败原因
  const [preparing, setPreparing] = useState(false);
  const [files, setFiles] = useState([]);
  const [text, setText] = useState('');

  // 强制重附：点了「重取附件」之后，下一条消息重新带全量上下文。
  const forceAttachRef = useRef(false);

  const taskPublishId = task?.taskPublishId ?? null;
  const sessionTitle = useMemo(
    () => (task ? sessionTitleOf(task) : ''),
    [task],
  );

  const boundRef = useRef(false);
  const contextMemo = useRef({ text: '', meta: null, at: 0 });
  const imageCache = useRef(new Map());
  const endRef = useRef(null);
  const fileInputRef = useRef(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const connected = state.connectionState === 'open';

  /**
   * 服务端上下文正文。同一份内容 60 秒内复用（和 route 上的缓存同寿命），
   * 连续追问时不必每次都重跑一遍附件提取。
   */
  const ensureContext = useCallback(
    async ({ force = false } = {}) => {
      const memo = contextMemo.current;
      if (!force && memo.text && Date.now() - memo.at < 60_000) {
        return memo;
      }
      const res = await fetch(
        `/api/yungu/task/${encodeURIComponent(taskPublishId)}/brief${
          force ? '?force=1' : ''
        }`,
        { cache: 'no-store' },
      );
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload.ok || !payload.context) {
        throw new Error(
          payload.message || `读取作业上下文失败（HTTP ${res.status}）`,
        );
      }
      contextMemo.current = {
        text: payload.context,
        meta: payload.meta ?? null,
        at: Date.now(),
      };
      setMeta(payload.meta ?? null);
      return contextMemo.current;
    },
    [taskPublishId],
  );

  // 接上这条作业自己的会话（按标题前缀找，其次按记住的 id）。找不到就先不建，
  // 第一条消息发出时由 sendMessage 建，随后补标题。
  useEffect(() => {
    if (!task || boundRef.current || !connected) return;
    boundRef.current = true;
    (async () => {
      try {
        const list = await chat.runtime.sessions.list({
          limit: 50,
          order: 'recent',
        });
        const rows = Array.isArray(list?.sessions) ? list.sessions : [];
        const remembered = readStored(savedIdKey(taskPublishId));
        let row =
          rows.find((item) => isTaskSession(rowTitle(item), taskPublishId)) ||
          rows.find(
            (item) =>
              remembered &&
              rowId(item) === remembered &&
              !isForeignTaskSession(rowTitle(item), taskPublishId),
          );
        if (!row && remembered) {
          try {
            const single = await chat.runtime.sessions.get(remembered);
            if (single && !isForeignTaskSession(single.title, taskPublishId)) {
              row = { id: remembered, title: single.title };
            }
          } catch {
            // 会话已被删：记住的 id 一并丢掉。
            try {
              window.localStorage.removeItem(savedIdKey(taskPublishId));
            } catch {}
          }
        }
        if (row) await chat.resumeSession(rowId(row));
      } catch {
        boundRef.current = false; // 没接上，下次连接就绪再试
      }
    })();
  }, [boundRef, chat, connected, task, taskPublishId]);

  // 挂载后先把上下文取一次：状态条能立刻告诉你附件读到了几个，
  // 第一次提问也不用等提取。
  useEffect(() => {
    if (!task || !connected) return;
    ensureContext()
      .then((memo) => setNotice({ kind: 'ok', meta: memo.meta }))
      .catch((error) =>
        setNotice({
          kind: 'failed',
          message: error?.message || String(error),
        }),
      );
  }, [connected, ensureContext, task]);

  const rows = useMemo(
    () => groupTranscriptRows(state.messages, state.tools),
    [state.messages, state.tools],
  );

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [state.messages, state.tools]);

  /**
   * 这条会话是否已经带过一次全量上下文（历史里有一条带围栏的用户消息）。
   * 用来实现「首条附全量、追问只发问题」：材料已经在会话历史里，追问不必
   * 每条都重发一遍要求正文和附件正文。
   */
  const contextAlreadySent = () =>
    stateRef.current.messages.some(
      (message) =>
        message?.role === 'user' &&
        String(message?.content || '').includes(CTX_OPEN),
    );

  /**
   * 发送：并行准备 → 组装一条消息 → 发出。任何一步失败都不静默丢消息。
   */
  const send = useCallback(async () => {
    const question = text.trim();
    if (!question && files.length === 0) return;
    const userFiles = files;
    setText('');
    setFiles([]);
    setPreparing(true);
    setNotice(null);

    // 追问（会话里已有全量上下文、也没点强制重附）只发问题本身；
    // 手动附加的文件仍然每条都处理。强制标志只在消息真正发出去后才清掉，
    // 失败时要还原，下一次重试仍会带上材料。
    const forced = forceAttachRef.current;
    const attachContext = forced || !contextAlreadySent();
    forceAttachRef.current = false;

    try {
      // 1) 并行准备：作业上下文、作业自己的图片原图。我手动附加的文件不再
      //    在这里转正文，而是作为原文件随消息交给 Hermes（file.attach），
      //    读不读、怎么读由 agent 自己决定。
      const declaredImages = meta?.images || [];
      const { images: userImages, files: userDocs } =
        splitAttachments(userFiles);
      const [memo, initial] = await Promise.all([
        attachContext
          ? ensureContext().catch((error) => {
              setNotice({
                kind: 'failed',
                message: error?.message || String(error),
              });
              return { text: '', meta: null, at: 0 };
            })
          : Promise.resolve({ text: '', meta: null, at: 0 }),
        attachContext
          ? fetchImageFiles(declaredImages, imageCache.current, taskPublishId)
          : Promise.resolve({ files: [], missing: [] }),
      ]);
      let imageFiles = initial.files;
      const missing = [...initial.missing];
      // 挂载时的预取还没给过 meta（例如第一次进页面就发问），这才有清单可取。
      if (attachContext) {
        const wanted = memo.meta?.images || [];
        if (wanted.length !== declaredImages.length) {
          const again = await fetchImageFiles(
            wanted,
            imageCache.current,
            taskPublishId,
          );
          imageFiles = again.files;
          missing.push(...again.missing);
        }
      }

      // 2) 组装：首条把作业材料装进围栏、我打的字排在最后；追问只发问题。
      //    我附的文件作为原文件单独附上，不占围栏正文。
      const questionBody = question || '（我附加了文件，请直接查看附件）';
      let message;
      if (attachContext && memo.text) {
        message = assemble(memo.text, missing, questionBody);
      } else {
        const parts = [];
        if (missing.length > 0) {
          parts.push(
            `【读取失败的文件】以下文件这次没读成功，你看不到内容：${missing.join(
              '、',
            )}。如果问题涉及它，请直接说我读不到，并让我重新提供，不要猜测其中内容。`,
          );
        }
        parts.push(questionBody);
        message = parts.join('\n\n');
      }

      // 3) 发出。图片按图像通道附加；其余文件（Word/PDF/…）走 file.attach
      //    原样交给 agent，WorkDash 不做正文提取。
      const images = [...imageFiles, ...userImages];
      const attachments = [...images, ...userDocs];
      let sent = false;
      try {
        await chat.sendMessage(message, attachments);
        sent = true;
      } catch (sendError) {
        if (images.length === 0) throw sendError;
        // 图片附不上不该拦住提问：去掉图片重发，文件照常附。
        await chat.sendMessage(
          appendInsideFence(
            message,
            `【本条消息没能附上的图片】${images
              .map((file) => file.name || '未命名图片')
              .join(
                '、',
              )}：原图读取失败，你看不到这些图的内容，涉及它们时直接让我重新提供。`,
          ),
          userDocs,
        );
        sent = true;
      }

      if (sent && !stateRef.current.storedSessionId) {
        await waitFor(() => Boolean(stateRef.current.storedSessionId));
      }
      const storedSessionId = stateRef.current.storedSessionId;
      if (storedSessionId) {
        writeStored(savedIdKey(taskPublishId), storedSessionId);
        // 标题要等第一条消息被接受、DB 里有了行才写得上；写不上也不影响接回会话。
        if (!isTaskSession(stateRef.current.title, taskPublishId)) {
          await renameQuietly(chat, storedSessionId, sessionTitle);
        }
      }
    } catch (error) {
      // 网关没连上、或整条链路失败：把内容还给输入框，明确报错。
      if (forced) forceAttachRef.current = true;
      setText(question);
      setFiles(userFiles);
      setNotice({
        kind: 'failed',
        message: error?.message || String(error),
      });
    } finally {
      setPreparing(false);
    }
  }, [chat, ensureContext, files, meta, sessionTitle, taskPublishId, text]);

  const statusLine = () => {
    if (preparing) {
      return forceAttachRef.current || !contextAlreadySent()
        ? '正在附上作业要求与附件正文…'
        : '正在发送…';
    }
    if (notice?.kind === 'failed')
      return `上下文未附加：${notice.message}（问题照常发出）`;
    if (!meta) return '正在读取作业要求与附件…';
    const parts = [
      `${meta.attachmentTotal} 个附件里 ${meta.attachmentRead} 个有正文`,
      meta.images?.length ? `原图 ${meta.images.length} 张随问题附上` : '',
      meta.attachmentFailed?.length
        ? `读不到：${meta.attachmentFailed.map((a) => a.name).join('、')}`
        : '',
    ].filter(Boolean);
    // 首条（或强制重附后的下一条）带全量材料；之后的追问只发问题本身，
    // 材料留在会话历史里，不用每条都重发。
    if (forceAttachRef.current || !contextAlreadySent()) {
      return `本次提问自动带上要求正文 + ${parts.join('，')}；之后的追问只发问题`;
    }
    return `作业材料已在本会话附过（${parts.join('，')}），追问只发问题；材料有更新时点「重取附件」`;
  };

  const offline = !connected;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {/* 状态条：这次提问会带上什么、附件读到几个。失败了也照常发问题，但原因摊开。 */}
      <div
        className={cn(
          'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs',
          notice?.kind === 'failed'
            ? 'border-[var(--danger)] bg-[var(--danger-container)] text-[var(--danger)]'
            : 'border-[var(--border)] bg-[var(--surface-container-low)] text-[var(--text-secondary)]',
        )}
      >
        <span className="min-w-0 flex-1 leading-relaxed">{statusLine()}</span>
        {preparing || !meta ? (
          <Loader2 size={14} className="shrink-0 animate-spin" />
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          className="shrink-0"
          title="重新提取要求正文与附件正文，并随下一条消息重发全量上下文（附件刚更新、或刚补传了文件时用）"
          onClick={() => {
            contextMemo.current = { text: '', meta: null, at: 0 };
            imageCache.current.clear();
            forceAttachRef.current = true;
            ensureContext({ force: true })
              .then((memo) => setNotice({ kind: 'ok', meta: memo.meta }))
              .catch((error) =>
                setNotice({
                  kind: 'failed',
                  message: error?.message || String(error),
                }),
              );
          }}
        >
          <RefreshCw size={14} />
          重取附件
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        {rows.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs leading-relaxed text-[var(--text-muted)]">
            直接提问就行。这条作业的第一条提问会自动连着要求正文和附件正文发给
            Hermes，之后的追问只发问题本身（材料已经在会话里了），不用手动粘贴。
          </p>
        ) : null}
        <div className="flex flex-col gap-3">
          {rows.map((row) => {
            if (row.type === 'work') {
              return (
                <div key={row.id} className="flex justify-start">
                  <WorkTrace
                    summary={row.summary}
                    reasoning={row.reasoning}
                    tools={row.tools}
                    running={row.running}
                    interrupted={row.interrupted}
                  />
                </div>
              );
            }
            if (
              row.type === 'user' ||
              row.type === 'assistant' ||
              row.type === 'other'
            ) {
              const raw = rowText(row.message);
              if (row.type === 'user') {
                // 纯注入的历史消息（早期版本发的独立上下文）不该伪装成我说的话。
                if (isContextOnly(raw)) {
                  return (
                    <div
                      key={row.id}
                      className="rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface-container-low)] px-3 py-2 text-xs text-[var(--text-muted)]"
                    >
                      工作台发过一份作业上下文（已并入每次提问）
                    </div>
                  );
                }
                // 用户气泡只显示他自己打的字，围栏里的材料整段剥掉。
                const visible = stripInjectedContext(raw);
                return (
                  <MessageBubble
                    key={row.id}
                    message={{
                      ...row.message,
                      content: visible || '（附件，无文字）',
                    }}
                  />
                );
              }
              return <MessageBubble key={row.id} message={row.message} />;
            }
            return null;
          })}
          {state.error ? (
            <p className="rounded-lg bg-[var(--danger-container)] px-3 py-2 text-xs text-[var(--danger)]">
              {state.error.message || String(state.error)}
            </p>
          ) : null}
        </div>
        <div ref={endRef} />
      </div>

      {/* 输入区。图片会被直接读图，文档会被服务端转成正文，都在同一条消息里出去。 */}
      <div className="shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2">
        {files.length > 0 ? (
          <ul className="mb-2 flex flex-wrap gap-1.5">
            {files.map((file, index) => (
              <li
                key={`${file.name}-${index}`}
                className="flex items-center gap-1 rounded-md bg-[var(--surface-container-high)] px-2 py-1 text-xs"
              >
                <FileText size={12} className="shrink-0" />
                <span className="max-w-[10rem] truncate">{file.name}</span>
                <button
                  type="button"
                  aria-label={`移除 ${file.name}`}
                  onClick={() =>
                    setFiles((prev) => prev.filter((_, i) => i !== index))
                  }
                >
                  <X size={12} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex items-end gap-2">
          <Button
            size="icon"
            variant="ghost"
            title="附加文件（图片会被直接读图，文档会转成正文）"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={16} />
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const picked = Array.from(event.target.files || []);
              if (picked.length > 0) setFiles((prev) => [...prev, ...picked]);
              event.target.value = '';
            }}
          />
          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event)) {
                event.preventDefault();
                if (!preparing) send();
              }
            }}
            rows={2}
            disabled={preparing}
            placeholder={
              offline
                ? 'Hermes 连接未就绪，重连后即可提问…'
                : '就这条作业提问…（Enter 发送，Shift+Enter 换行）'
            }
            className="min-h-[2.75rem] flex-1 resize-none rounded-md border border-[var(--border)] bg-[var(--surface-container-low)] px-3 py-2 text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] disabled:opacity-60"
          />
          {state.running ? (
            <Button
              size="icon"
              variant="ghost"
              title="中断当前回答"
              onClick={() => chat.stop()}
            >
              <Square size={16} />
            </Button>
          ) : (
            <Button
              size="icon"
              disabled={preparing || (!text.trim() && files.length === 0)}
              title={
                notice?.kind === 'failed'
                  ? '发送（上下文没取到，只发问题 —— 状态条有原因）'
                  : '发送（会自动附上作业要求正文与附件正文）'
              }
              onClick={send}
            >
              <Send size={16} />
            </Button>
          )}
        </div>
      </div>

      <PromptDialogs
        approval={state.approval}
        clarify={state.clarify}
        sudo={state.sudo}
        secret={state.secret}
        onApproval={chat.respondApproval}
        onClarify={chat.respondClarify}
        onSecret={chat.respondSecret}
      />
    </div>
  );
}

/**
 * 写会话标题。第一条消息刚被接受时 DB 行可能还没落好，PATCH 会失败，重试一次；
 * 再失败就算了 —— 本地记住的 session id 也能接上同一条会话。
 */
async function renameQuietly(chat, sessionId, title) {
  if (!sessionId || !title) return false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await chat.renameSession(sessionId, title);
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  }
  return false;
}
