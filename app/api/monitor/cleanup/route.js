/**
 * GET  /api/monitor/cleanup — 可释放的缓存目标与当前占用（给资源监控页的
 * 「释放资源」区块用）。
 * POST /api/monitor/cleanup  body { target } — 清空对应缓存目录（只清内容，
 * 保留目录本身）。
 *
 * 只收纯缓存：删掉后按需自动重新下载/重新渲染，不碰任何用户数据。
 * 目录由下面的白名单写死，不接受请求传入路径 —— 即使 env 配错，
 * POST 也会因为路径后缀校验不过而拒绝，防止把别的目录当缓存清掉。
 */

import { NextResponse } from 'next/server';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const dynamic = 'force-dynamic';

const TARGETS = [
  {
    id: 'dingtalk-media',
    // 与 app/api/dingtalk/media/route.js 的 MEDIA_DIR 同源：清的是它落盘的
    // 那份缓存，清掉后缓存未命中路径会按需重新下载。
    label: '钉钉媒体缓存',
    desc: '聊天图片与文件的本地下载缓存，清掉后打开消息时按需重新下载',
    dir: () => process.env.DINGTALK_MEDIA_DIR || '/data/dingtalk-media',
  },
  {
    // 与 lib/hermes/pdfPages.js 的 cacheDir() 同源：作业 PDF 原件与渲染页图，
    // 下次查看时该路径未命中会重新去云谷拉取。
    id: 'yungu-page-cache',
    label: '云谷附件页缓存',
    desc: '作业 PDF 原件与渲染出的页图，清掉后查看作业时按需重新拉取',
    dir: () =>
      path.join(
        process.env.YUNGU_DATA_DIR || path.join(os.homedir(), 'yungu-data'),
        'page-cache',
      ),
  },
];

/** 递归统计目录占用。目录不存在按 0 处理（首次部署还没生成缓存）。 */
async function dirSize(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0 };
  }
  let bytes = 0;
  let files = 0;
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const sub = await dirSize(p);
      bytes += sub.bytes;
      files += sub.files;
    } else if (ent.isFile()) {
      try {
        bytes += (await fs.stat(p)).size;
        files += 1;
      } catch {
        // 竞态：统计途中文件被删/被换名，跳过即可。
      }
    }
  }
  return { bytes, files };
}

/** 清空目录内容（保留目录）。返回删除前的占用，作为「释放了多少」。 */
async function emptyDir(dir) {
  const freed = await dirSize(dir);
  const names = await fs.readdir(dir).catch(() => []);
  for (const name of names) {
    await fs
      .rm(path.join(dir, name), { recursive: true, force: true })
      .catch(() => {});
  }
  return freed;
}

function normalize(dir) {
  return dir.replace(/\/+$/, '') || '/';
}

export async function GET() {
  const targets = await Promise.all(
    TARGETS.map(async (t) => {
      const { bytes, files } = await dirSize(t.dir());
      return { id: t.id, label: t.label, desc: t.desc, bytes, files };
    }),
  );
  return NextResponse.json(
    { ok: true, targets },
    { headers: { 'cache-control': 'no-store' } },
  );
}

export async function POST(request) {
  let body = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const target = TARGETS.find((t) => t.id === body?.target);
  if (!target) {
    return NextResponse.json(
      { ok: false, error: 'bad_target', message: '未知的清理目标' },
      { status: 400, headers: { 'cache-control': 'no-store' } },
    );
  }

  // 后缀校验是最后一道闸：env 被指到别的目录时宁可拒绝也不要误删。
  const dir = normalize(target.dir());
  const expectedSuffix = target.id === 'dingtalk-media' ? 'dingtalk-media' : 'page-cache';
  if (!dir.endsWith(expectedSuffix)) {
    return NextResponse.json(
      {
        ok: false,
        error: 'bad_dir',
        message: `缓存目录配置异常（${dir}），已拒绝清理`,
      },
      { status: 500, headers: { 'cache-control': 'no-store' } },
    );
  }

  const freed = await emptyDir(dir);
  return NextResponse.json(
    {
      ok: true,
      target: target.id,
      freedBytes: freed.bytes,
      freedFiles: freed.files,
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}
