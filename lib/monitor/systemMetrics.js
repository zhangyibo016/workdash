/**
 * lib/monitor/systemMetrics.js — 服务器资源采样器：CPU / 内存 / 磁盘。
 *
 * 数据源全部来自 /proc 与 statfs，这些在容器里同样是主机全局视图：
 *   - /proc/stat      → 整机 + 每核 CPU 时间片（jiffies）
 *   - /proc/loadavg   → 1/5/15 分钟负载
 *   - /proc/meminfo   → 内存与 swap（容器看到的是宿主机全量）
 *   - /proc/diskstats → 物理盘累计读写扇区（算增量得吞吐）
 *   - fs.statfs       → 各文件系统容量；容器内 '/'(overlay) 透传宿主根盘，
 *                        '/exchange' 等 bind mount 透传数据盘
 *   - /proc/[pid]/    → 进程占用；口径自适应（procScope）：compose 提供
 *                        pid: "host" 时为整机进程，否则仅本容器进程
 *
 * 采样器由 instrumentation.js 在服务启动时拉起，间隔 MONITOR_SAMPLE_MS
 * （当前部署为 2s），历史保留 MONITOR_HISTORY_S（默认 6h）。历史放在环形
 * 缓冲里、缓冲挂在 globalThis 单例上——instrumentation 与路由是不同 bundle
 * 的两个模块实例，只有共享同一份状态，后台采样曲线才不依赖页面是否打开。
 */

import fs from 'node:fs';
import os from 'node:os';

// ---------------------------------------------------------------- 跨实例单例
// Next 的 instrumentation.js 与 API 路由会被 webpack 打进**不同 bundle**，
// 本模块因此存在两个实例；模块级可变状态（环形缓冲、定时器、采样基线）会
// 各自一份——表现为"后台 2s 采样在跑，但路由读不到，曲线只能靠客户端轮询
// 拉动填充"。所有跨请求状态必须挂在 globalThis 单例上，两个实例引用同一份。
const G = (globalThis.__wdMetrics ??= {
  history: [], // 环形缓冲（数组尾部为最新）
  inflight: null, // takeSampleSafe 的去重锁
  started: false,
  intervalHandle: null,
  prevProcs: null,
  prevProcsAt: 0,
  prevCpu: null,
  prevDisk: null,
  prevStamp: 0,
});

const SAMPLE_MS = clampInt(process.env.MONITOR_SAMPLE_MS, 5000, 1000, 60000);
const HISTORY_MS = clampInt(process.env.MONITOR_HISTORY_S, 6 * 3600, 60, 86400) * 1000;
// 内核 HZ（jiffies/秒）。绝大多数发行版是 100；异常机型可用 env 覆盖。
const HZ = clampInt(process.env.MONITOR_HZ, 100, 50, 1000);

function clampInt(raw, fallback, min, max) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

const SECTOR_BYTES = 512;
const PAGE_BYTES = 4096; // statm 的页大小；Linux 主流架构均为 4K

// 磁盘容量监视的候选挂载点：容器里 '/' 是宿主根盘（overlay 透传底层 fs 统计），
// /exchange、/vault、/ft 都是宿主 /data 的 bind mount（同一 ext4，去重后留一个）。
// 在宿主机直接跑（dev）时 /exchange 不存在，会被跳过。
const DEFAULT_DISK_CANDIDATES = [
  { path: '/', label: '系统盘' },
  { path: '/data', label: '数据盘' },
  { path: '/exchange', label: '数据盘' },
  { path: '/vault', label: '数据盘' },
];

const WHOLE_DISK_RE = /^(hd[a-z]+|sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;

function readFileSafe(path) {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- CPU

function parseProcStat(text) {
  if (!text) return null;
  const lines = text.split('\n');
  let agg = null;
  const cores = [];
  for (const line of lines) {
    if (!line.startsWith('cpu')) break; // cpu 行都在最前面
    const parts = line.trim().split(/\s+/);
    const vals = parts.slice(1).map(Number);
    // user nice system idle iowait irq softirq steal guest guest_nice
    const idle = vals[3] || 0;
    const iowait = vals[4] || 0;
    const total = vals.reduce((s, v) => s + (Number.isFinite(v) ? v : 0), 0);
    const busy = total - idle - iowait;
    const rec = { total, busy };
    if (parts[0] === 'cpu') agg = rec;
    else cores.push(rec);
  }
  if (!agg) return null;
  return { agg, cores };
}

function usageFromDelta(prev, cur) {
  if (!prev || !cur) return null;
  const dt = cur.total - prev.total;
  if (dt <= 0) return null;
  return Math.min(100, Math.max(0, ((cur.busy - prev.busy) / dt) * 100));
}

function cpuModel() {
  const text = readFileSafe('/proc/cpuinfo');
  if (!text) return os.cpus()[0]?.model || '';
  const m = text.match(/model name\s*:\s*(.+)/);
  return m ? m[1].trim() : '';
}

// ---------------------------------------------------------------- 内存

function parseMeminfo() {
  const text = readFileSafe('/proc/meminfo');
  if (!text) {
    const total = os.totalmem();
    const free = os.freemem();
    return {
      totalBytes: total,
      freeBytes: free,
      availableBytes: free,
      cacheBytes: 0,
      buffersBytes: 0,
      usedBytes: total - free,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
    };
  }
  const kb = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+) kB/);
    if (m) kb[m[1]] = Number(m[2]) * 1024;
  }
  const total = kb.MemTotal || 0;
  const available = kb.MemAvailable ?? kb.MemFree ?? 0;
  const cache = (kb.Cached || 0) + (kb.SReclaimable || 0);
  const buffers = kb.Buffers || 0;
  const swapTotal = kb.SwapTotal || 0;
  const swapUsed = swapTotal - (kb.SwapFree || 0);
  return {
    totalBytes: total,
    freeBytes: kb.MemFree || 0,
    availableBytes: available,
    cacheBytes: cache,
    buffersBytes: buffers,
    usedBytes: Math.max(0, total - available),
    swapTotalBytes: swapTotal,
    swapUsedBytes: Math.max(0, swapUsed),
  };
}

function parseLoadavg(text) {
  if (!text) return [null, null, null];
  const parts = text.trim().split(/\s+/).slice(0, 3).map(Number);
  return [parts[0] ?? null, parts[1] ?? null, parts[2] ?? null];
}

// ---------------------------------------------------------------- 磁盘容量

function resolveDiskConfigs() {
  const custom = String(process.env.MONITOR_DISKS || '').trim();
  const candidates = [];
  if (custom) {
    for (const item of custom.split(/[,\s]+/).filter(Boolean)) {
      const idx = item.lastIndexOf(':');
      if (idx > 1) candidates.push({ path: item.slice(0, idx), label: item.slice(idx + 1) });
      else candidates.push({ path: item, label: item });
    }
  } else {
    candidates.push(...DEFAULT_DISK_CANDIDATES);
  }
  const seenFs = new Set();
  const out = [];
  for (const c of candidates) {
    let s;
    try {
      s = fs.statfsSync(c.path);
    } catch {
      continue; // 该挂载点在此环境不存在
    }
    // 同一文件系统（如 /exchange 与 /vault 都是宿主 /data）只留第一个。
    // blocks/files 在演示窗口内近似恒定，作为去重签名足够稳定。
    const key = `${s.type}-${s.blocks}-${s.files}`;
    if (seenFs.has(key)) continue;
    seenFs.add(key);
    out.push({ ...c, fsType: fsTypeName(s.type) });
  }
  return out;
}

function fsTypeName(type) {
  const hex = (type >>> 0).toString(16);
  if (hex === 'ef53' || hex === '00ef53') return 'ext4';
  if (hex === '9123683e') return 'btrfs';
  if (hex === '58465342') return 'xfs';
  if (hex === 'f2f52818' || hex === '0116130') return 'gfs2';
  if (hex === 'ff532c45' || hex === '794c6f64' || hex === '794c7630') return 'overlayfs';
  return `0x${hex}`;
}

async function statDisk(conf) {
  try {
    const s = await fs.promises.statfs(conf.path);
    const total = s.blocks * s.bsize;
    const used = (s.blocks - s.bfree) * s.bsize;
    const avail = s.bavail * s.bsize;
    if (total <= 0) return null;
    return {
      path: conf.path,
      label: conf.label,
      fsType: fsTypeName(s.type),
      totalBytes: total,
      usedBytes: used,
      availBytes: avail,
      usedPct: Math.min(100, (used / total) * 100),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 磁盘 IO

// /proc/diskstats 字段（官方文档口径）：
//  1 major  2 minor  3 name
//  4 reads_completed  5 reads_merged  6 sectors_read  7 ms_reading
//  8 writes_completed 9 writes_merged 10 sectors_written 11 ms_writing
function readDiskTotals() {
  const text = readFileSafe('/proc/diskstats');
  if (!text) return null;
  let sectorsRead = 0;
  let sectorsWritten = 0;
  let completedRead = 0;
  let completedWrite = 0;
  for (const line of text.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p.length < 11) continue;
    if (!WHOLE_DISK_RE.test(p[2])) continue;
    sectorsRead += Number(p[5]) || 0;
    sectorsWritten += Number(p[9]) || 0;
    completedRead += Number(p[3]) || 0;
    completedWrite += Number(p[7]) || 0;
  }
  return { sectorsRead, sectorsWritten, completedRead, completedWrite };
}

function ioFromDelta(prev, cur, dtSec) {
  if (!prev || !cur || dtSec <= 0) return null;
  return {
    readBytesPerSec: Math.max(0, ((cur.sectorsRead - prev.sectorsRead) * SECTOR_BYTES) / dtSec),
    writeBytesPerSec: Math.max(0, ((cur.sectorsWritten - prev.sectorsWritten) * SECTOR_BYTES) / dtSec),
    readIops: Math.max(0, (cur.completedRead - prev.completedRead) / dtSec),
    writeIops: Math.max(0, (cur.completedWrite - prev.completedWrite) / dtSec),
  };
}

// ---------------------------------------------------------------- 进程 Top

// 容器 PID 空间隔离，/proc 只有本容器进程；宿主机直跑时则是全量进程。
// 页面上会注明口径，这里只负责如实采集。
function readProcessStats() {
  let pids;
  try {
    pids = fs.readdirSync('/proc', { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
      .map((d) => d.name);
  } catch {
    return [];
  }
  const out = [];
  for (const pid of pids) {
    const stat = readFileSafe(`/proc/${pid}/stat`);
    if (!stat) continue;
    const close = stat.lastIndexOf(')');
    if (close < 0) continue;
    const name = stat.slice(stat.indexOf('(') + 1, close);
    const f = stat.slice(close + 2).split(' ');
    // f[11]=utime f[12]=stime（相对 ')' 之后的字段编号）
    const jiffies = (Number(f[11]) || 0) + (Number(f[12]) || 0);
    let rssBytes = 0;
    const statm = readFileSafe(`/proc/${pid}/statm`);
    if (statm) rssBytes = (Number(statm.split(' ')[1]) || 0) * PAGE_BYTES; // statm 以页计
    let uid = null;
    const status = readFileSafe(`/proc/${pid}/status`);
    if (status) {
      const m = status.match(/^Uid:\s+(\d+)/m);
      if (m) uid = Number(m[1]);
    }
    let cmd = name;
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
      if (raw) cmd = raw.slice(0, 120);
    } catch { /* kernel thread 等读不到 cmdline */ }
    out.push({ pid: Number(pid), name, jiffies, rssBytes, uid, cmd });
  }
  return out;
}

// prev* 进程基线存放于 globalThis 单例 G（跨 bundle 实例共享）

function computeTopProcesses(nowMs) {
  const cur = readProcessStats();
  const result = { scope: procScope(), procTotal: cur.length, topCpu: [], topMem: [] };
  if (!cur.length) return result;
  const withCpu = cur.map((p) => {
    let cpuPct = null;
    if (G.prevProcs) {
      const prev = G.prevProcs.get(p.pid);
      const dtSec = (nowMs - G.prevProcsAt) / 1000;
      if (prev && dtSec > 0) {
        cpuPct = Math.max(0, ((p.jiffies - prev.jiffies) / (dtSec * HZ)) * 100);
      }
    }
    return { ...p, cpuPct };
  });
  G.prevProcs = new Map(cur.map((p) => [p.pid, { jiffies: p.jiffies }]));
  G.prevProcsAt = nowMs;
  // 只保留「真正观测到」的 CPU 样本：新出现/长期为 0 的进程（内核线程等）没有
  // 比较价值，还挤占 Top 名额。真正忙的核心进程必然 > 0。
  result.topCpu = withCpu
    .filter((p) => p.cpuPct > 0)
    .sort((a, b) => b.cpuPct - a.cpuPct)
    .slice(0, 8)
    .map(({ jiffies, ...rest }) => rest);
  result.topMem = [...cur]
    .sort((a, b) => b.rssBytes - a.rssBytes)
    .slice(0, 8)
    .map(({ jiffies, ...rest }) => rest);
  return result;
}

// ---------------------------------------------------------------- 采样主循环

let diskConfigs = null;
// prev* 采样基线与 started/intervalHandle 均存放于 globalThis 单例 G；
// history 是数组引用，解构后两个实例共享同一只环形缓冲。
const { history } = G;

function inContainer() {
  // /.dockerenv 存在或 cgroup 含 docker 即认为是容器环境（只影响展示文案）。
  try {
    if (fs.existsSync('/.dockerenv')) return true;
  } catch { /* ignore */ }
  try {
    return /docker|kubepods|containerd/.test(fs.readFileSync('/proc/1/cgroup', 'utf8'));
  } catch {
    return false;
  }
}

// 进程数据的真实口径：看 PID 1 是谁。compose 给 app 开了 pid: host 时
// /proc/1 是宿主 systemd，进程表即整机视图；否则是容器 init，只见本容器。
// （inContainer() 判断的是“部署形态”，两者在开了 pid:host 后会分叉。）
function procScope() {
  const comm = (readFileSafe('/proc/1/comm') || '').trim();
  return /^(systemd|init)$/.test(comm) ? 'host' : 'container';
}

function kernelHostname() {
  const h = (readFileSafe('/proc/sys/kernel/hostname') || '').trim();
  return h || os.hostname();
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function takeSample() {
  if (!diskConfigs) diskConfigs = resolveDiskConfigs();

  // CPU / IO 需要两次读数才能算出区间占用率。冷启动时快速补一个 400ms 基线，
  // 保证第一个样本就带可用的百分比，而不是 null。
  let cur = parseProcStat(readFileSafe('/proc/stat'));
  let curDisk = readDiskTotals();
  if (!G.prevCpu && cur) {
    G.prevCpu = cur;
    G.prevDisk = curDisk;
    G.prevStamp = Date.now();
    await sleep(400);
    cur = parseProcStat(readFileSafe('/proc/stat'));
    curDisk = readDiskTotals();
  }

  const now = Date.now();
  const dtSec = (now - G.prevStamp) / 1000;

  const cpuPct = G.prevCpu ? usageFromDelta(G.prevCpu.agg, cur?.agg) : null;
  const corePcts =
    G.prevCpu && cur && cur.cores.length === G.prevCpu.cores.length
      ? cur.cores.map((c, i) => usageFromDelta(G.prevCpu.cores[i], c))
      : [];

  const io = G.prevDisk ? ioFromDelta(G.prevDisk, curDisk, dtSec) : null;

  G.prevCpu = cur;
  G.prevDisk = curDisk;
  G.prevStamp = now;

  const disks = [];
  for (const conf of diskConfigs) {
    const d = await statDisk(conf);
    if (d) disks.push(d);
  }

  const loadText = readFileSafe('/proc/loadavg');
  const load = parseLoadavg(loadText);

  return {
    t: now,
    cpu: { usagePct: cpuPct, cores: corePcts, load },
    mem: parseMeminfo(),
    io,
    disks,
    processes: computeTopProcesses(now),
  };
}

function pushHistory(sample) {
  history.push(sample);
  const cutoff = sample.t - HISTORY_MS;
  while (history.length && history[0].t < cutoff) history.shift();
}

// tick 与 getSnapshot 的按需补采可能并发进入；takeSample 会改写 prev* 基线，
// 并发跑会把区间算成 0 长度。同一时刻只允许一次采样，后来者复用这次的结果。
// 锁本体位于 G.inflight，跨 bundle 实例同样生效。
function takeSampleSafe() {
  if (G.inflight) return G.inflight;
  G.inflight = (async () => {
    try {
      return await takeSample();
    } finally {
      G.inflight = null;
    }
  })();
  return G.inflight;
}

export function startMetricsSampler() {
  if (G.started) return;
  G.started = true;
  const tick = async () => {
    try {
      const sample = await takeSampleSafe();
      pushHistory(sample);
    } catch (err) {
      console.error('[monitor] sample failed:', err?.message || err);
    }
  };
  tick();
  G.intervalHandle = setInterval(tick, SAMPLE_MS);
  G.intervalHandle.unref?.();
}

export function stopMetricsSampler() {
  if (G.intervalHandle) clearInterval(G.intervalHandle);
  G.intervalHandle = null;
  G.started = false;
}

export function getMeta() {
  return {
    // pid: host 共享的是 PID 空间，UTS 仍隔离——/proc/sys/kernel/hostname 读到的
    // 是容器 ID。主机名由 compose override 的 MONITOR_HOSTNAME 显式声明。
    hostname: String(process.env.MONITOR_HOSTNAME || '').trim() || kernelHostname(),
    platform: `${os.type()} ${os.release()}`,
    cpuModel: cpuModel(),
    cores: os.cpus().length,
    uptimeSec: Math.round(os.uptime()),
    bootTimeSec: (() => {
      try {
        return Number(readFileSafe('/proc/stat').match(/^btime\s+(\d+)/m)[1]);
      } catch {
        return null;
      }
    })(),
    scope: inContainer() ? 'container' : 'host',
    sampleMs: SAMPLE_MS,
    historyMs: HISTORY_MS,
  };
}

/** 最新快照；数据陈旧（采样循环曾被冻结）时现场补采一次。 */
export async function getSnapshot() {
  const latest = history[history.length - 1];
  const staleLimit = Math.max(SAMPLE_MS * 2, 15000);
  if (!latest || Date.now() - latest.t > staleLimit) {
    try {
      const s = await takeSampleSafe();
      pushHistory(s);
    } catch { /* 返回已有数据 */ }
  }
  return history[history.length - 1] || null;
}

/** 把窗口内历史降采样到 ≤maxPoints 个点，供图表使用。 */
export function getSeries(windowSec = 300, maxPoints = 240) {
  if (!history.length) return [];
  const latest = history[history.length - 1].t;
  const from = Math.max(history[0].t, latest - windowSec * 1000);
  const rows = history.filter((s) => s.t >= from);
  if (!rows.length) return [];
  const spanMs = rows[rows.length - 1].t - rows[0].t || 1;
  const bucketCount = Math.min(maxPoints, rows.length);
  const bucketMs = spanMs / bucketCount;
  const out = [];
  let bucket = null;
  let bucketIdx = -1;
  let n = 0;
  const flush = () => {
    if (!bucket || n === 0) return;
    out.push({
      ...bucket,
      cpu: bucket.cpu / n,
      load1: bucket.load1 / n,
      memUsedGB: bucket.memUsedGB / n,
      memCacheGB: bucket.memCacheGB / n,
      memFreeGB: bucket.memFreeGB / n,
      readMBs: bucket.readMBs / n,
      writeMBs: bucket.writeMBs / n,
    });
  };
  for (const s of rows) {
    const idx = Math.min(bucketCount - 1, Math.floor((s.t - rows[0].t) / bucketMs));
    // 用显式的 bucketIdx 比较而不是 out.length：历史有时间空洞（事件循环卡顿）时
    // idx 会跳变，out.length 的隐性不变式会被破坏。空洞本身不补零点。
    if (!bucket || idx !== bucketIdx) {
      flush();
      bucket = {
        t: s.t,
        cpu: 0,
        load1: 0,
        memUsedGB: 0,
        memCacheGB: 0,
        memFreeGB: 0,
        readMBs: 0,
        writeMBs: 0,
      };
      bucketIdx = idx;
      n = 0;
    }
    const GB = 1024 ** 3;
    bucket.cpu += s.cpu.usagePct ?? 0;
    bucket.load1 += s.cpu.load[0] ?? 0;
    // 三个分量必须精确相加等于物理内存：usedBytes 取 total-MemAvailable（已扣掉
    // 可回收缓存），所以「缓存/缓冲」只能是 available-MemFree 的可回收部分，
    // 「空闲」用 MemFree。旧写法把 Cached+SReclaimable 全量再叠一遍，与
    // MemAvailable 口径重叠，堆叠会超过物理内存、空闲恒为 0。
    bucket.memUsedGB += s.mem.usedBytes / GB;
    bucket.memCacheGB += Math.max(0, s.mem.availableBytes - s.mem.freeBytes) / GB;
    bucket.memFreeGB += s.mem.freeBytes / GB;
    bucket.readMBs += (s.io?.readBytesPerSec ?? 0) / 1024 ** 2;
    bucket.writeMBs += (s.io?.writeBytesPerSec ?? 0) / 1024 ** 2;
    n += 1;
  }
  flush();
  return out;
}
