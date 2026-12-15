/**
 * lib/dashboard/store.js — 建议栏的持久化（vault 内 .workdash/，不建表）。
 *
 * 为什么放文件而不是 Prisma 表：
 *  - 这些是派生缓存 + 调度状态，丢了可以重建，不该进主库依赖迁移；
 *  - 点目录（.workdash/）本来就被索引器与 gbrain sync 跳过，不会污染笔记；
 *  - 与 dingtalk-monitor 的配置/状态同一套约定，运维一眼能找到。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveVaultPath } from '@/lib/vault';

const DIR = '.workdash/dashboard';

async function ensureDir(relativeDir = DIR) {
  const absolute = resolveVaultPath(relativeDir);
  await fs.mkdir(absolute, { recursive: true });
  return absolute;
}

export function dashboardDir() {
  return resolveVaultPath(DIR);
}

export async function readJson(relativePath, fallback = null) {
  try {
    const absolute = resolveVaultPath(path.posix.join(DIR, relativePath));
    const text = await fs.readFile(absolute, 'utf8');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** 读原始文本（早报的热点简报由宿主机 cron 生成后放进来）。 */
export async function readText(relativePath, fallback = null) {
  try {
    const absolute = resolveVaultPath(path.posix.join(DIR, relativePath));
    return await fs.readFile(absolute, 'utf8');
  } catch {
    return fallback;
  }
}

export async function writeJson(relativePath, value) {
  await ensureDir();
  const absolute = resolveVaultPath(path.posix.join(DIR, relativePath));
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  const target = `${absolute}.${process.pid}.tmp`;
  await fs.writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(target, absolute);
}

export async function writeText(relativePath, text) {
  await ensureDir();
  const absolute = resolveVaultPath(path.posix.join(DIR, relativePath));
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, text, 'utf8');
}

export async function appendLine(relativePath, line) {
  await ensureDir();
  const absolute = resolveVaultPath(path.posix.join(DIR, relativePath));
  await fs.appendFile(absolute, `${line}\n`, 'utf8');
}

/** 清理 N 天前的早报与临时文件，避免 .workdash 无限增长。 */
export async function pruneOldFiles({ keepDays = 14, now = Date.now() } = {}) {
  const dirs = ['digests', 'news'];
  const cutoff = now - keepDays * 86400000;
  for (const sub of dirs) {
    const absolute = resolveVaultPath(path.posix.join(DIR, sub));
    let entries = [];
    try {
      entries = await fs.readdir(absolute);
    } catch {
      continue;
    }
    await Promise.all(
      entries.map(async (name) => {
        const file = path.join(absolute, name);
        try {
          const stat = await fs.stat(file);
          if (stat.mtimeMs < cutoff) await fs.unlink(file);
        } catch {
          /* 文件被并发删掉就算了 */
        }
      }),
    );
  }
}
