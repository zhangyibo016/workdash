import { NextResponse } from 'next/server';
import { readSnapshot, taskEntries } from '@/lib/yungu/snapshots';
import { getTaskResult, resolveOriginalFileUrl } from '@/lib/yungu/client';
import { detectContentType, extensionOf, stemOf } from '@/lib/yungu/contentType';
import { DEFAULT_DPI, getRenderedPage } from '@/lib/hermes/pdfPages';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const FILE_HOST = 'https://task.yungu.org';
const UPSTREAM_TIMEOUT_MS = 20_000;
// Course material includes lecture videos well past 25 MiB, and the response is
// streamed rather than buffered, so the cap is about bounding a single request
// rather than bounding memory.
const MAX_BYTES = 256 * 1024 * 1024;
// ?page=N 的分辨率区间：低于 72 看不清小字，高于 200 单页 PNG 就上 2MB 了
const MIN_DPI = 72;
const MAX_DPI = 200;

/**
 * Looks up an attachment by its Yungu file id in the local snapshot and streams
 * it from the public file host.
 *
 * The id is resolved against the snapshot rather than passed straight to the
 * upstream URL so this route can only ever serve files that actually belong to
 * an assignment WorkDash has already collected — it is not an open proxy.
 *
 * `?submitted=<taskPublishId>` additionally resolves against the caller's own
 * submission for that assignment, fetched live from `/api/getTaskResult`. Those
 * files are not in the snapshot (only teacher-published attachments are), and
 * they are the ones a student most wants to re-open when revising. Resolution
 * still goes through a real submission lookup rather than accepting a bare id,
 * so this stays closed to arbitrary file ids.
 *
 * `?variant=original` switches the upstream from the converted preview to the
 * uploaded original; see the comment at the fetch site. The response echoes
 * `x-attachment-variant` so a client can tell which one it got.
 */
export async function GET(request, { params }) {
  const { id } = await params;
  const wanted = String(id ?? '').trim();
  if (!/^\d+$/.test(wanted)) {
    return NextResponse.json(
      { ok: false, error: 'bad_id' },
      { status: 400, headers: { 'cache-control': 'no-store' } },
    );
  }

  const snapshot = readSnapshot('tasks.json');
  const owners = taskEntries(snapshot).filter((task) =>
    (task.attachments || []).some((a) => String(a.id) === wanted),
  );
  let attachment = owners
    .flatMap((task) => task.attachments)
    .find((a) => String(a.id) === wanted);

  let submittedFor = '';
  if (!attachment) {
    submittedFor = new URL(request.url).searchParams.get('submitted') || '';
    if (submittedFor && /^\d+$/.test(submittedFor.trim())) {
      try {
        const result = await getTaskResult(submittedFor.trim());
        const files = Array.isArray(result?.fileList) ? result.fileList : [];
        attachment = files
          .map((file) => ({
            id: file.fileId ?? file.id ?? null,
            name: file.fileName ?? file.name ?? '未命名文件',
          }))
          .find((file) => file.id != null && String(file.id) === wanted);
        if (attachment) owners.length = 0;
      } catch {
        // Fall through to the 404 below: a submission lookup failure should read
        // as "not available", not as a 500.
      }
    }
  }

  if (!attachment) {
    return NextResponse.json(
      { ok: false, error: 'unknown_attachment' },
      { status: 404, headers: { 'cache-control': 'no-store' } },
    );
  }

  // 带 `?task=` 时按作业收紧：这个 id 必须是该作业的附件（或该作业里我自己的提交
  // 文件），否则 404。问 Hermes 每次给上下文附原图都带这个参数，于是面板能读到的
  // 文件永远限于当前这条作业，而不是快照里出现过的任意 id。
  const scopedTask = new URL(request.url).searchParams.get('task');
  if (scopedTask && /^\d+$/.test(scopedTask.trim())) {
    const scopeId = scopedTask.trim();
    const inScope =
      Boolean(submittedFor) && String(submittedFor) === scopeId
        ? true
        : owners.some((task) => String(task?.taskPublishId ?? '') === scopeId);
    if (!inScope) {
      return NextResponse.json(
        { ok: false, error: 'not_in_task', task: scopeId },
        { status: 404, headers: { 'cache-control': 'no-store' } },
      );
    }
  }

  // `?page=N`：把这份 PDF 的第 N 页渲染成 PNG。
  //
  // 存在的理由：线上一批附件是「没有文字层的 PDF」（扫描件、设计课的空白学习单、
  // 整本书），文字提取注定为空，唯一的读法是把页面变成图片走 image.attach_bytes。
  // 谁来决定渲染哪几页：lib/mcp/tools/yungu.js 的 readAttachment 判定并缓存，
  // 作业简报只把页码写进 meta.images，面板再逐页回到这里取图 —— 这样 base64
  // 不会挤进简报正文。
  //
  // 放在作用域收紧之后：能渲染的附件与能下载的附件必须是同一批，不做开放代理。
  const pageParam = new URL(request.url).searchParams.get('page');
  if (pageParam !== null && pageParam !== '') {
    return serveRenderedPage(wanted, pageParam, new URL(request.url));
  }

  // Two upstreams, same file id:
  //   preview (default) → /api/preview_file, which converts documents to PDF.
  //                       Fast to render and the only thing the inline <iframe>
  //                       and the fullscreen viewer can display.
  //   original           → /api/new_download_file, the bytes as uploaded. Saving
  //                       a previewed .pages/.docx produces a file the OS
  //                       rejects ("格式无效"), so this is what 下载 must use.
  // The rule the rest of the code base follows: preview_file is for *reading*
  // and rendering, new_download_file is for *keeping*. Never hand out preview
  // bytes under the original file's name.
  const wantOriginal =
    new URL(request.url).searchParams.get('variant') === 'original';
  const filename = attachment.name || `file-${wanted}`;
  // `?variant=original` is a *download* request. Even when the original is not
  // available and we fall back to the converted preview, the answer must still
  // be an attachment — an inline PDF behind a 下载 button is how the user ends
  // up with a file they cannot open.
  const asDownload = wantOriginal;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    let upstream = `${FILE_HOST}/api/preview_file?id=${encodeURIComponent(wanted)}`;
    let variant = 'preview';
    if (wantOriginal) {
      try {
        // Signed URL is short-lived, so resolve per request rather than caching.
        upstream = await resolveOriginalFileUrl(wanted);
        variant = 'original';
      } catch {
        // No session, expired session, or an id the platform will not hand out.
        // A converted file still beats a dead button, so fall through to the
        // preview copy rather than erroring.
        variant = 'preview';
      }
    }

    const res = await fetch(upstream, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { accept: '*/*' },
    });
    if (!res.ok) {
      return NextResponse.json(
        { ok: false, error: 'upstream_error', status: res.status },
        { status: 502, headers: { 'cache-control': 'no-store' } },
      );
    }

    // Trust the advertised length when present, but enforce the cap while
    // reading too: buffering first and checking afterwards would let an
    // arbitrarily large download into memory before the guard ever ran.
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared && declared > MAX_BYTES) {
      controller.abort();
      return NextResponse.json(
        { ok: false, error: 'too_large', bytes: declared },
        { status: 413, headers: { 'cache-control': 'no-store' } },
      );
    }

    // The content-type has to be settled before the response headers go out, so
    // pull the first chunk, classify it, and hand it back to the stream as chunk
    // zero. A 64 KiB read is nothing next to the 256 MiB cap.
    const reader = res.body.getReader();
    const first = await reader.read();
    const head = first.done ? Buffer.alloc(0) : Buffer.from(first.value);
    if (!head.length) {
      // 0 bytes is not a file, it is a failed upload (the platform records the
      // file row and still hands out a signed URL). Serving it as a 0 KB
      // `.pptx` only surfaces later as "Mac 无法打开", so say it here instead.
      controller.abort();
      await reader.cancel().catch(() => {});
      return NextResponse.json(
        {
          ok: false,
          error: 'empty_file',
          message: '云谷上的这个文件是 0 字节（上传未完成），请重新上传',
          variant,
        },
        { status: 502, headers: { 'cache-control': 'no-store' } },
      );
    }
    const type = detectContentType(
      head,
      extensionOf(filename),
      res.headers.get('content-type'),
    );
    // The name must describe the bytes, never the button. preview_file turns
    // Office/iWork into PDF, so `GradientDescent_Lecture_CN.pptx` can come back
    // as PDF bytes; naming that response `.pptx` makes every "save as" produce a
    // file the OS rejects. Only the real original keeps its own extension.
    const servedName =
      type === 'application/pdf' && extensionOf(filename) !== 'pdf'
        ? `${stemOf(filename)}.pdf`
        : filename;

    let seen = head.length;
    let sentHead = false;
    const stream = new ReadableStream({
      async pull(streamController) {
        if (!sentHead) {
          sentHead = true;
          if (head.length) streamController.enqueue(head);
          if (first.done) {
            streamController.close();
            return;
          }
        }
        const { done, value } = await reader.read();
        if (done) {
          streamController.close();
          return;
        }
        seen += value.byteLength;
        if (seen > MAX_BYTES) {
          controller.abort();
          await reader.cancel().catch(() => {});
          streamController.error(new Error('too_large'));
          return;
        }
        streamController.enqueue(value);
      },
      cancel() {
        controller.abort();
        return reader.cancel().catch(() => {});
      },
    });

    return new NextResponse(stream, {
      headers: {
        'content-type': type,
        ...(declared ? { 'content-length': String(declared) } : undefined),
        // The original is what the user asked to keep, so *any* answer to
        // `variant=original` is served as an attachment (even a fallback
        // preview — it is still the file they asked to save). The bare preview
        // stays inline or the <iframe> would download instead of rendering.
        'content-disposition': `${asDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(servedName)}`,
        'cache-control': 'private, max-age=3600',
        // Tells the client which upstream actually answered, so a silent
        // fallback to the converted copy is visible rather than mysterious.
        'x-attachment-variant': variant,
        'x-attachment-name': encodeURIComponent(servedName),
        'x-task-titles': encodeURIComponent(
          owners.length ? owners.map((t) => t.title).join(' | ') : '',
        ),
      },
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error: 'fetch_failed',
        message: error?.message || String(error),
      },
      { status: 504, headers: { 'cache-control': 'no-store' } },
    );
  } finally {
    clearTimeout(timer);
  }
}

export const runtime = 'nodejs';

/**
 * `?page=N&dpi=110` 的那条分支：交回渲染好的 PNG。
 *
 * 状态码按原因分开，好让面板知道该说什么：501 = 环境没渲染器（该修镜像），
 * 404 = 页码超出这份 PDF 的页数，502 = 上游/渲染本身出问题。
 */
async function serveRenderedPage(id, pageParam, url) {
  const page = Number.parseInt(pageParam, 10);
  if (!Number.isFinite(page) || page < 1) {
    return NextResponse.json(
      { ok: false, error: 'bad_page', page: pageParam },
      { status: 400, headers: { 'cache-control': 'no-store' } },
    );
  }
  const dpiParam = Number.parseInt(url.searchParams.get('dpi') || '', 10);
  const dpi = Number.isFinite(dpiParam)
    ? Math.min(MAX_DPI, Math.max(MIN_DPI, dpiParam))
    : DEFAULT_DPI;

  try {
    const {
      buffer,
      page: rendered,
      pageCount,
    } = await getRenderedPage({
      attachmentId: id,
      page,
      dpi,
    });
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'content-length': String(buffer.byteLength),
        'cache-control': 'private, max-age=3600',
        'x-yungu-page': String(rendered),
        'x-yungu-page-count': String(pageCount),
      },
    });
  } catch (error) {
    const code = error?.code || 'render_failed';
    const status =
      code === 'renderer_missing'
        ? 501
        : code === 'page_out_of_range' || code === 'bad_attachment_id'
          ? 404
          : 502;
    return NextResponse.json(
      {
        ok: false,
        error: code,
        message: String(error?.message || '').slice(0, 200),
      },
      { status, headers: { 'cache-control': 'no-store' } },
    );
  }
}
