/**
 * lib/fetch/settings.js — the capture console's store.
 *
 * Everything the Files panel controls about 抓取 lives here: which sources are
 * enabled, the parameters each source pre-fills, whether a capture commits to
 * git, and the budgets (timeouts / sizes) the sources run under.
 *
 * Two-layer resolution: `lib/config.js` (env) supplies the default, a saved
 * override replaces it, and `null` means "inherit the env default". That keeps
 * `.env` meaningful without forcing anyone to edit it — and it is why the
 * console shows the current default as a placeholder instead of a value.
 *
 * The file itself lives in the vault at `.workdash/capture.json` rather than in
 * Postgres: prisma/schema.prisma has no generic settings table, so a new table
 * would mean a migration, and the panel is meant to travel with the vault it
 * writes into. Dot-prefixed paths are skipped by the indexer (see
 * SKIP_PATTERNS in lib/vault.js) and by gbrain's sync, so configuration never
 * shows up as brain content.
 *
 * The SSRF gate (`fetchAllowPrivateHosts`) is deliberately NOT stored here: the
 * dashboard has no authentication of its own (README: put it behind a reverse
 * proxy), so "allow capturing internal hosts" stays an env-only decision.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import config from '@/lib/config';
import { resolveVaultPath } from '@/lib/vault';

export const SETTINGS_RELATIVE_PATH = '.workdash/capture.json';

/**
 * Bounds mirror the `numberEnv` min/max used in lib/config.js. Duplicated on
 * purpose: numberEnv keeps its bounds local to each key, and a panel that
 * accepted any number would let one typo stall a request for an hour.
 */
export const LIMIT_BOUNDS = {
  fetchTimeoutMs: { min: 1_000, max: 120_000, label: '网页抓取超时（毫秒）' },
  fetchMaxBytes: {
    min: 10_000,
    max: 20_000_000,
    label: '网页响应上限（字节）',
  },
  dwsTimeoutMs: { min: 1_000, max: 300_000, label: '钉钉命令超时（毫秒）' },
  dwsMaxBufferBytes: {
    min: 65_536,
    max: 104_857_600,
    label: '钉钉命令输出上限（字节）',
  },
};

// 自动抓取的间隔（分钟）。下限防的是把 dws 连环打成 DoS，上限防的是设成一年。
export const AUTO_INTERVAL_BOUNDS = { min: 5, max: 24 * 60 };
export const AUTO_INTERVAL_DEFAULT_MINUTES = 60;

const ENV_DEFAULT_LIMITS = {
  fetchTimeoutMs: () => config.fetchTimeoutMs,
  fetchMaxBytes: () => config.fetchMaxBytes,
  dwsTimeoutMs: () => config.dwsTimeoutMs,
  dwsMaxBufferBytes: () => config.dwsMaxBufferBytes,
};

function blankSettings() {
  return {
    version: 1,
    commitAfterCapture: false,
    autoCapture: {
      enabled: false,
      intervalMinutes: AUTO_INTERVAL_DEFAULT_MINUTES,
      lastRunAt: null,
      lastSummary: null,
    },
    sources: {},
    limits: {
      fetchTimeoutMs: null,
      fetchMaxBytes: null,
      dwsTimeoutMs: null,
      dwsMaxBufferBytes: null,
    },
    updatedAt: null,
  };
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function coerceLimit(key, value) {
  if (value === null || value === '' || value === undefined) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(`${LIMIT_BOUNDS[key].label}必须是数字`);
  }
  const { min, max } = LIMIT_BOUNDS[key];
  if (number < min || number > max) {
    throw new Error(`${LIMIT_BOUNDS[key].label}需在 ${min} ~ ${max} 之间`);
  }
  return Math.round(number);
}

/**
 * Normalizes any input (saved file or panel payload) into the stored shape,
 * dropping anything unrecognized so a stale panel cannot write junk keys.
 * @param {unknown} input
 * @param {{ sourceIds?: string[] }} [options] sources to accept in `sources`
 */
export function normalizeSettings(input, { sourceIds } = {}) {
  const next = blankSettings();
  if (!isRecord(input)) return next;

  next.commitAfterCapture = Boolean(input.commitAfterCapture);

  const auto = isRecord(input.autoCapture) ? input.autoCapture : {};
  const minutes = Number(auto.intervalMinutes);
  if (
    auto.intervalMinutes !== undefined &&
    auto.intervalMinutes !== null &&
    (!Number.isFinite(minutes) ||
      minutes < AUTO_INTERVAL_BOUNDS.min ||
      minutes > AUTO_INTERVAL_BOUNDS.max)
  ) {
    throw new Error(
      `自动抓取间隔需在 ${AUTO_INTERVAL_BOUNDS.min} ~ ${AUTO_INTERVAL_BOUNDS.max} 分钟之间`,
    );
  }
  next.autoCapture = {
    enabled: Boolean(auto.enabled),
    intervalMinutes: Number.isFinite(minutes)
      ? Math.round(minutes)
      : AUTO_INTERVAL_DEFAULT_MINUTES,
    lastRunAt: typeof auto.lastRunAt === 'string' ? auto.lastRunAt : null,
    lastSummary:
      typeof auto.lastSummary === 'string'
        ? auto.lastSummary.slice(0, 400)
        : null,
  };

  if (isRecord(input.limits)) {
    for (const key of Object.keys(LIMIT_BOUNDS)) {
      next.limits[key] = coerceLimit(key, input.limits[key]);
    }
  }

  if (isRecord(input.sources)) {
    for (const [id, entry] of Object.entries(input.sources)) {
      if (!/^[a-z][a-z0-9_-]{0,30}$/.test(id)) continue;
      if (sourceIds && !sourceIds.includes(id)) continue;
      const params = isRecord(entry?.params) ? entry.params : {};
      const cleanParams = {};
      for (const [name, value] of Object.entries(params)) {
        if (!/^[a-z][a-z0-9_]{0,30}$/.test(name)) continue;
        // Values are kept as strings because that is what the dialog's fields
        // hold; each source parses them again when it reads its defaults.
        if (value === null || value === undefined) continue;
        cleanParams[name] = String(value).slice(0, 200);
      }
      next.sources[id] = {
        enabled: entry?.enabled === undefined ? true : Boolean(entry.enabled),
        // Opt-in per source: 定时抓取 runs unattended, so it needs the source to
        // be runnable from saved parameters alone (`auto` in its meta) AND ticked
        // here. 网页 never qualifies — a URL only exists once a human pastes one.
        autoEnabled: Boolean(entry?.autoEnabled),
        params: cleanParams,
      };
    }
  }

  if (typeof input.updatedAt === 'string') next.updatedAt = input.updatedAt;
  return next;
}

function settingsFile() {
  if (!config.vaultPath) return null;
  return resolveVaultPath(SETTINGS_RELATIVE_PATH);
}

/**
 * The saved settings merged over the defaults. A missing file is the normal
 * case (never an error); an unreadable or corrupt file is reported through
 * `readError` so the console can say so instead of silently resetting.
 */
export async function loadSettings() {
  const file = settingsFile();
  if (!file) {
    return {
      ...blankSettings(),
      storage: null,
      readError: '未配置 VAULT_PATH，抓取设置无法保存（改动只会留在内存里）',
    };
  }

  let raw = null;
  let readError = null;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') readError = `读取设置失败：${error.message}`;
  }

  let parsed = null;
  if (raw !== null) {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      readError = `设置文件不是合法 JSON（${error.message}），已按默认值运行`;
      parsed = null;
    }
  }

  return {
    ...normalizeSettings(parsed),
    storage: file,
    readError,
    usingDefaults: raw === null,
  };
}

/**
 * Partial update: only the keys present in `patch` change. Written atomically
 * because the panel can save while a capture is mid-flight.
 * @param {object} patch
 * @param {{ sourceIds?: string[] }} [options]
 */
export async function saveSettings(patch, { sourceIds } = {}) {
  const file = settingsFile();
  if (!file) {
    throw new Error('未配置 VAULT_PATH，无法保存抓取设置');
  }

  const current = await loadSettings();
  const patchSources = isRecord(patch?.sources) ? patch.sources : {};
  if (sourceIds) {
    const unknown = Object.keys(patchSources).filter(
      (id) => !sourceIds.includes(id),
    );
    if (unknown.length) {
      throw new Error(`未知的抓取来源：${unknown.join('、')}`);
    }
  }

  const merged = {
    commitAfterCapture:
      patch?.commitAfterCapture === undefined
        ? current.commitAfterCapture
        : patch.commitAfterCapture,
    autoCapture: {
      ...current.autoCapture,
      ...(isRecord(patch?.autoCapture) ? patch.autoCapture : {}),
    },
    limits: { ...current.limits, ...(patch?.limits || {}) },
    sources: { ...current.sources, ...patchSources },
    updatedAt: new Date().toISOString(),
  };

  // A partial save must not delete the sources it did not mention, so the
  // already-stored ids stay legal even when this caller only knows about one.
  const allowedIds = sourceIds
    ? [...new Set([...sourceIds, ...Object.keys(current.sources)])]
    : undefined;
  const next = normalizeSettings(merged, { sourceIds: allowedIds });

  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
  return { ...next, storage: file, readError: null };
}

/**
 * Per-source view used by the API route: `enabled` defaults to true so the
 * console has to be told to switch a source off, and `params` are the saved
 * pre-fill values for the dialog.
 * @param {string} id
 */
export async function sourceSettings(id) {
  const settings = await loadSettings();
  const entry = settings.sources[id] || { enabled: true, params: {} };
  return {
    enabled: entry.enabled !== false,
    autoEnabled: entry.autoEnabled === true,
    params: { ...entry.params },
    settings,
  };
}

/**
 * The scheduler's write-back after an automatic run: when it ran and what it
 * reported, so the console can show that next to the switch instead of leaving
 * the user wondering whether the timer is alive.
 */
export async function recordAutoRun({ at, summary }) {
  return saveSettings({
    autoCapture: {
      lastRunAt: at ? new Date(at).toISOString() : null,
      lastSummary: summary ? String(summary).slice(0, 400) : null,
    },
  });
}

/**
 * Effective budgets for a capture, in milliseconds and bytes. Sources call this
 * instead of reading `config` so one panel edit reaches every source at once.
 */
export async function captureLimits() {
  const settings = await loadSettings();
  const out = { fetchUserAgent: config.fetchUserAgent };
  for (const key of Object.keys(LIMIT_BOUNDS)) {
    const override = settings.limits[key];
    const resolved =
      override === null || override === undefined
        ? ENV_DEFAULT_LIMITS[key]()
        : override;
    // Never let a missing env key turn into NaN downstream: `spawnSync` rejects
    // a NaN timeout and takes the whole source down (钉钉 did exactly that).
    // A broken default degrades to the middle of the documented range instead.
    if (!Number.isFinite(resolved)) {
      const { min, max } = LIMIT_BOUNDS[key];
      out[key] = Math.max(min, Math.floor((min + max) / 2));
      continue;
    }
    out[key] = resolved;
  }
  return out;
}

export const SSRF_ENV_KEY = 'FETCH_ALLOW_PRIVATE_HOSTS';

/** Internal-host allowance stays env-only; the console reports it read-only. */
export function allowPrivateHosts() {
  return config.fetchAllowPrivateHosts;
}
