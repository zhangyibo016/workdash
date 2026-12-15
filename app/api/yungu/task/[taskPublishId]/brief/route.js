import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import { buildTaskBrief } from '@/lib/yungu/taskBrief';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 180;

const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

/**
 * 提取一次作业正文要跑 LibreOffice/PDF/OCR，秒级；面板挂载、重发、刷新都会再来
 * 一轮。缓存 60 秒只为把这几次合并成一次，作业内容改动一分钟内也会生效。
 */
const TTL_MS = 60_000;
const cache = new Map();

/**
 * 一条作业的上下文正文（纪律 + 作业信息 + 要求正文 + 附件清单 + 每个附件的正文）。
 *
 * 问 Hermes 面板在会话首条提问（或「重取附件」后的下一条）时取一次，放进
 * `<<<CTX>>>` 围栏里，再把用户的问题接在围栏之后 —— 材料在前、问题在最后，
 * 模型读完参考材料后一定看得到最终指令。之后的追问只发问题本身，材料留在
 * 会话历史里，不再逐条重发。
 * 提取这件事必须在服务端做完：浏览器那边逐个抓附件、逐个调提取接口，任何一步失败
 * 都只是少一块内容，Hermes 拿着半截上下文照样作答。
 *
 * ?force=1 跳过缓存（附件刚更新、或刚手动补传了文件时用）。
 */
export async function GET(request, { params }) {
  const { taskPublishId } = await params;
  const id = String(taskPublishId ?? '').trim();
  if (!id) return errorResponse('缺少 taskPublishId', 400);

  const force = new URL(request.url).searchParams.get('force') === '1';
  const hit = cache.get(id);
  if (!force && hit && Date.now() - hit.at < TTL_MS) {
    return NextResponse.json(
      { ...hit.payload, cached: true },
      { headers: NO_STORE },
    );
  }

  try {
    const { context, meta } = await buildTaskBrief(id);
    const payload = {
      ok: true,
      context,
      meta,
      chars: context.length,
      builtAt: new Date().toISOString(),
    };
    cache.set(id, { at: Date.now(), payload });
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    const reason = error?.reason;
    if (reason === 'unknown_task') {
      return errorResponse(error.message, 404);
    }
    console.error('[yungu] 构建作业上下文失败:', error);
    return NextResponse.json(
      {
        ok: false,
        error: 'brief_failed',
        message: error?.message || '构建作业上下文失败',
      },
      { status: 502, headers: NO_STORE },
    );
  }
}
