/**
 * services/host-purge/server.js — 宿主「释放运行内存」特权小助手。
 *
 * 为什么单独一个服务：资源监控（/monitor）看到的是整机内存，而 app 容器是
 * 无特权的（没有 CAP_SYS_ADMIN，/proc/sys 只读），写不了
 * /proc/sys/vm/drop_caches。这个容器带 privileged + root，只做这一件事：
 *
 *   POST /purge → sync（把脏页落盘）+ 把可回收页缓存 drop 掉
 *
 * 口径与监控页一致：内存读数来自 /proc/meminfo（容器里同样是宿主全局视图），
 * drop_caches 不会结束进程、不删数据，只是把 buff/cache 里可回收的部分标记
 * 为可用；下次读盘会按需重新缓存（代价：短期磁盘读变慢一点）。
 *
 * 只监听 compose 内网、不发布端口；调用方只有 app 的 /api/monitor/purge。
 * 无鉴权是有意的：这是幂等的安全操作，且网关不把本端口暴露到公网。
 */

const http = require('node:http');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const PORT = Number(process.env.PORT || 9105);
const HOST = process.env.HOST || '0.0.0.0';
const DROP_CACHES = '/proc/sys/vm/drop_caches';

function readMeminfo() {
  const kb = {};
  for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+) kB/);
    if (m) kb[m[1]] = Number(m[2]) * 1024;
  }
  return {
    totalBytes: kb.MemTotal || 0,
    availableBytes: kb.MemAvailable ?? kb.MemFree ?? 0,
    freeBytes: kb.MemFree || 0,
    buffersBytes: kb.Buffers || 0,
    cacheBytes: (kb.Cached || 0) + (kb.SReclaimable || 0),
  };
}

/**
 * 释放页缓存。返回前后读数与释放量。
 * 写 drop_caches 需要 root/CAP_SYS_ADMIN；失败时抛错，由调用方转成 5xx。
 */
function purgePageCache() {
  const before = readMeminfo();
  execFileSync('sync', [], { stdio: 'ignore' });
  fs.writeFileSync(DROP_CACHES, '3\n');
  const after = readMeminfo();
  const cacheBefore = before.cacheBytes + before.buffersBytes;
  const cacheAfter = after.cacheBytes + after.buffersBytes;
  return {
    before,
    after,
    // 页缓存（含 buff/cache）实际下降量，给 UI 显示「释放了多少」。
    freedCacheBytes: Math.max(0, cacheBefore - cacheAfter),
    // MemAvailable 增量：真正能被应用马上拿去用的那部分。
    freedAvailableBytes: Math.max(0, after.availableBytes - before.availableBytes),
  };
}

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && path === '/health') {
    return json(res, 200, {
      ok: true,
      uid: process.getuid?.() ?? null,
      dropCachesWritable: (() => {
        try {
          fs.accessSync(DROP_CACHES, fs.constants.W_OK);
          return true;
        } catch {
          return false;
        }
      })(),
    });
  }

  if (req.method === 'POST' && path === '/purge') {
    try {
      const result = purgePageCache();
      console.log(
        `[host-purge] freed cache ${(result.freedCacheBytes / 1024 ** 2).toFixed(1)} MiB ` +
          `(+available ${(result.freedAvailableBytes / 1024 ** 2).toFixed(1)} MiB)`,
      );
      return json(res, 200, { ok: true, ...result });
    } catch (err) {
      const message = String(err?.message || err);
      console.error('[host-purge] purge failed:', message);
      return json(res, err?.code === 'EACCES' ? 403 : 500, {
        ok: false,
        error: err?.code === 'EACCES' ? 'permission_denied' : 'purge_failed',
        message:
          err?.code === 'EACCES'
            ? `没有写 ${DROP_CACHES} 的权限，容器需要 privileged + root`
            : message,
      });
    }
  }

  return json(res, 404, { ok: false, error: 'not_found' });
});

server.listen(PORT, HOST, () => {
  const uid = process.getuid?.() ?? '?';
  console.log(`[host-purge] listening on ${HOST}:${PORT} (uid=${uid})`);
});
