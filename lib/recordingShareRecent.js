/**
 * 「昨天 / 今天」两天上过的课，以及每节课的纪要是否已经拉取。用于纪要
 * 中心底部的课程条：已拉取的课按云谷课表的科目色显示，其余显示灰色。
 *
 * 「是否拉取」有两路证据：
 *  1. 平台 `GET /transcripts` 返回的 `pulled`（导入 worker 拉过详情后为 true）
 *  2. vault 里确实存在 `Class Summary/<科目>/<日期> - *.md`
 * 任意一路成立就算已拉取；平台请求失败时只用本地笔记兜底。
 *
 * 课表来自采集器快照（schedule.json + schedule-next.json），颜色直接用
 * 云谷课表里的 color，并按平台同样的规则过滤掉不需要纪要的课。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readSnapshot, writeSnapshot } from '@/lib/yungu/snapshots';
import { resolveVaultPath } from '@/lib/vault';
import { cleanName } from '@/lib/yungu/courseware';
import { rsFetch, recordingShareConfig } from '@/lib/recordingShare';
import { beijingDate, normalizeCourseName } from '@/lib/recordingShareMatch';
import { transcriptsEnabled } from '@/lib/recordingShareTranscriptAccess';

const ROOT = 'Class Summary';
const RECENT_CACHE = 'schedule-recent-cache.json';
const BJ_OFFSET_MS = 8 * 60 * 60 * 1000;
const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const TRANSCRIPT_CACHE_MS = 3 * 60 * 1000;

// 平台上传课表时会丢掉这些课：体育、留白、辅导、班会、EL、HS。
// 它们本来就不派纪要任务，近两天列表里也没必要出现。
const SKIP_COURSE_RE = /(体育|留白|辅导|班会|EL|HS)/;

const FALLBACK_COLORS = [
  '#4E79A7',
  '#59A14F',
  '#B07AA1',
  '#E15759',
  '#76B7B2',
  '#EDC948',
  '#FF9DA7',
  '#9C755F',
];

function bjDateKey(date) {
  const shifted = new Date(date.getTime() + BJ_OFFSET_MS);
  return shifted.toISOString().slice(0, 10);
}

function weekdayLabel(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  if (!y || !m || !d) return '';
  return WEEKDAY_LABELS[new Date(y, m - 1, d).getDay()] || '';
}

function courseKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[-_ ](?:i{1,3}|iv|v)$/i, '');
}

function resolveSubjectFolder(subject, folders) {
  const cleaned = cleanName(subject) || '未分类';
  if (folders.includes(cleaned)) return cleaned;
  const wanted = courseKey(cleaned);
  const match = folders.find((folder) => courseKey(folder) === wanted);
  return match || cleaned;
}

/**
 * 扫描 `Class Summary` 下每个科目文件夹，返回 `${folder}/${date}` 集合。
 * 只关心最近两天，避免把整个 vault 的纪要都读一遍。
 */
function summaryDatesByFolder(dates) {
  const wanted = new Set(dates);
  const found = new Set();
  const folders = [];
  let entries;
  try {
    entries = fs.readdirSync(resolveVaultPath(ROOT), { withFileTypes: true });
  } catch {
    return { folders, found };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    folders.push(entry.name);
    let names;
    try {
      names = fs.readdirSync(resolveVaultPath(path.join(ROOT, entry.name)));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const date = name.slice(0, 10);
      if (wanted.has(date) && name.startsWith(`${date} - `)) {
        found.add(`${entry.name}/${date}`);
      }
    }
  }

  return { folders, found };
}

function daysFromSnapshot(snapshot) {
  const days = Array.isArray(snapshot?.days) ? snapshot.days : [];
  return new Map(days.filter((day) => day?.date).map((day) => [day.date, day]));
}

let transcriptCache = { at: 0, map: new Map() };

/**
 * 平台侧 `pulled` 状态：`${规范化课名}|${上海日期}` → { id, pulled }。
 * 3 分钟内复用，避免每 60 秒轮询都打一次平台。
 */
async function platformTranscripts() {
  if (!transcriptsEnabled() || !recordingShareConfig().configured) {
    return new Map();
  }
  if (Date.now() - transcriptCache.at < TRANSCRIPT_CACHE_MS) {
    return transcriptCache.map;
  }

  const map = new Map();
  try {
    const list = await rsFetch('/transcripts', { timeout: 15000 });
    for (const item of Array.isArray(list) ? list : []) {
      if (!item) continue;
      const key = `${normalizeCourseName(item.course_name || item.course_code)}|${
        beijingDate(item.starts_at) || ''
      }`;
      map.set(key, {
        id: item.id,
        pulled: Boolean(item.pulled),
      });
    }
  } catch (error) {
    console.warn(
      '[recording-share-recent] 拉取纪要状态失败，使用本地笔记判断',
      error?.message || error,
    );
  }

  transcriptCache = { at: Date.now(), map };
  return map;
}

/**
 * @param {Date} [now]
 * @returns {Promise<{date: string, label: string, weekday_label: string, entries: Array}[]>}
 */
export async function recentCourseDays(now = new Date()) {
  const today = bjDateKey(now);
  const yesterday = bjDateKey(new Date(now.getTime() - 24 * 60 * 60 * 1000));

  const schedule = readSnapshot('schedule.json');
  const next = readSnapshot('schedule-next.json');
  const cached = readSnapshot(RECENT_CACHE);
  const days = new Map([
    ...daysFromSnapshot(cached),
    ...daysFromSnapshot(next),
    ...daysFromSnapshot(schedule),
  ]);

  // 采集器每天会裁掉已经过去的日子，昨天的课表就没了。把每天看到的
  // 课表落一份小缓存，「昨天」才能稳定显示；只留昨天和今天。
  const keep = new Set([yesterday, today]);
  const cacheDays = [...days.values()].filter((day) => keep.has(day.date));
  try {
    writeSnapshot(RECENT_CACHE, {
      updatedAt: new Date().toISOString(),
      days: cacheDays,
    });
  } catch {
    // 缓存写失败不影响本次展示。
  }

  const { folders, found } = summaryDatesByFolder([yesterday, today]);
  const platform = await platformTranscripts();

  const result = [];
  for (const { date, label } of [
    { date: yesterday, label: '昨天' },
    { date: today, label: '今天' },
  ]) {
    const day = days.get(date);
    const entries = (Array.isArray(day?.entries) ? day.entries : [])
      .filter(
        (entry) =>
          entry?.isCourse &&
          entry.start &&
          entry.end &&
          String(entry.end) > String(entry.start) &&
          !SKIP_COURSE_RE.test(String(entry.name || '')),
      )
      .map((entry, index) => {
        const name = String(entry.name || '').trim();
        const folder = resolveSubjectFolder(name, folders);
        const remote = platform.get(
          `${normalizeCourseName(name)}|${date}`,
        );
        return {
          course_name: name,
          start: entry.start,
          end: entry.end,
          location: entry.location || '',
          color:
            entry.color ||
            FALLBACK_COLORS[index % FALLBACK_COLORS.length],
          has_transcript: found.has(`${folder}/${date}`) || Boolean(remote?.pulled),
        };
      })
      .sort((a, b) => a.start.localeCompare(b.start));

    result.push({
      date,
      label,
      weekday_label: weekdayLabel(date),
      entries,
    });
  }

  return result;
}