import fs from 'node:fs';
import { resolveVaultPath } from '@/lib/vault';

/**
 * Timetable course name → vault subject folder.
 *
 * The two sources intentionally don't share a naming convention: the timetable
 * shows `荣誉物理 I`, while the vault folder (synced from courseware) is
 * `荣誉物理-I`. Heuristics in `currentSubject.js` cover most of it, but a
 * mapping is the explicit, reviewable authority — and it can be edited without
 * a redeploy.
 *
 * Vault file: `meetings/subject-map.json`
 *   { "荣誉物理 I": "荣誉物理-I", ... }
 *
 * The file is merged over the defaults below; entries whose target folder does
 * not exist are ignored, so a stale mapping can never file a note into a
 * non-existent subject.
 */
export const SUBJECT_MAP_VAULT_PATH = 'meetings/subject-map.json';

/**
 * Defaults for the courses observed in this school's timetable. New terms add
 * names to the vault file rather than here; these keep the recorder useful on
 * a fresh install before anyone edits that file.
 */
export const DEFAULT_SUBJECT_ALIASES = {
  'EL-高中English Win time': 'EL-高中English-Win-time',
  'S Academic English 1': 'S-Academic-English-1-I',
  '体育 I': '体育-I',
  '语文 I': '语文-I',
  '大学AI建模与算法 I': '大学AI建模与算法-I',
  '大学软件工程 I': '大学软件工程-I',
  '荣誉全球理解研究：历史、地理与社会 I':
    '荣誉全球理解研究：历史、地理与社会-I',
  '荣誉物理 I': '荣誉物理-I',
  '荣誉预备微积分 G10 I': '荣誉预备微积分-G10-I',
};

function readVaultAliases() {
  const file = resolveVaultPath(SUBJECT_MAP_VAULT_PATH);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([from, to]) =>
          typeof from === 'string' &&
          from.trim() &&
          typeof to === 'string' &&
          to.trim(),
      ),
    );
  } catch {
    return {};
  }
}

// Editing the file should take effect on the next request; stat-based caching
// keeps that cheap without a deploy.
let cache = { mtimeMs: -1, size: -1, aliases: null };

export function loadSubjectAliases() {
  const file = resolveVaultPath(SUBJECT_MAP_VAULT_PATH);
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = null;
  }
  const mtimeMs = stat?.mtimeMs ?? 0;
  const size = stat?.size ?? 0;
  if (cache.aliases && cache.mtimeMs === mtimeMs && cache.size === size) {
    return cache.aliases;
  }
  const aliases = { ...DEFAULT_SUBJECT_ALIASES, ...readVaultAliases() };
  cache = { mtimeMs, size, aliases };
  return aliases;
}
