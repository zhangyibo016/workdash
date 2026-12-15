/**
 * services/yungu-bridge/snapshotGuard.mjs — 快照写入护栏（纯逻辑）。
 *
 * 两条不变量：
 *  1) 抓取返回 0 条时，不覆盖上一份好快照，并在 status.json 标记 stale=<label>；
 *  2) 抓取成功写入后，必须清除**本 label** 的 stale 标记。
 *
 * 第 2 条是 2026-11-27 补的：旧实现只置位不清除，stale 永久粘住 —— 实测
 * tasksFetchedAt 是刚抓的、却仍报 staleSnapshot:"tasks"，该字段完全无法用来
 * 判断数据新旧。只清自己这个 label，不影响其它源（如 schedule）的标记。
 *
 * 读写与日志由调用方注入，便于测试；本模块不碰文件系统。
 */

/** 快照里第一个命中的数组字段的长度；都没有则 0。 */
export function countItems(snapshot, keys) {
  for (const key of keys) {
    const value = snapshot?.[key];
    if (Array.isArray(value)) return value.length;
  }
  return 0;
}

/**
 * 轮次收尾时合并 status：护栏拥有的字段一律以**磁盘当前值**为准。
 *
 * 为什么需要它：采集器在轮次开始读一份 status 副本，护栏在轮次中途改写
 * stale/lastGoodAt/lastEmptyAt，收尾若直接用内存副本覆盖，就会把护栏刚清掉的
 * stale 又写回来 —— 2026-11-27 实测 stale 从 11-18 一直粘到当天，
 * tasksFetchedAt 明明是新的却仍报 staleSnapshot:"tasks"。
 *
 * @param {object|null} onDisk  收尾时重新读到的磁盘 status
 * @param {object} cycleStatus  本轮内存里累积的 status
 * @returns {object}
 */
export const GUARD_OWNED_KEYS = ['stale', 'lastGoodAt', 'lastEmptyAt'];

export function mergeCycleStatus(onDisk, cycleStatus) {
  const disk = onDisk || {};
  const merged = { ...disk, ...cycleStatus };
  for (const key of GUARD_OWNED_KEYS) {
    if (key in disk) merged[key] = disk[key];
    else delete merged[key];
  }
  return merged;
}

/**
 * @param {object} args
 * @param {string} args.name              快照文件名，如 'tasks.json'
 * @param {object} args.value             本次抓取结果
 * @param {string[]} args.keys            计数字段候选
 * @param {string} args.label             stale 标记用的名字，如 'tasks'
 * @param {(name:string)=>object|null} args.readSnapshot
 * @param {(name:string, value:object)=>void} args.writeSnapshot
 * @param {(msg:string)=>void} args.log
 * @param {()=>string} [args.now]         便于测试的时钟
 * @returns {boolean} 是否写入了新快照
 */
export function writeSnapshotGuarded({
  name,
  value,
  keys,
  label,
  readSnapshot,
  writeSnapshot,
  log,
  now = () => new Date().toISOString(),
}) {
  const previous = readSnapshot(name);
  const previousCount = countItems(previous, keys);
  const nextCount = countItems(value, keys);

  if (previousCount > 0 && nextCount === 0) {
    log(`WARN ${label} returned 0 items, keeping previous snapshot (${previousCount} items)`);
    const at = now();
    writeSnapshot('status.json', {
      ...(readSnapshot('status.json') || {}),
      fetchedAt: at,
      stale: label,
      lastGoodAt: previous.fetchedAt,
      lastEmptyAt: at,
    });
    return false;
  }

  writeSnapshot(name, value);

  // 成功即解除本 label 的 stale（不变量 2）。
  const status = readSnapshot('status.json');
  if (status && status.stale === label) {
    const next = { ...status };
    delete next.stale;
    delete next.lastEmptyAt;
    next.lastGoodAt = value?.fetchedAt ?? now();
    writeSnapshot('status.json', next);
  }
  return true;
}
