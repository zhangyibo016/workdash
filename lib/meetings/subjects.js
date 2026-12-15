import fs from 'node:fs/promises';
import { resolveVaultPath } from '@/lib/vault';

/**
 * Subject options for meeting uploads/recordings, derived from the course
 * folders in the vault's `yungu/` directory (kept in sync by the yungu bridge).
 *
 * Directories that are clearly data buckets rather than courses are filtered
 * out; everything else is offered as-is so the list follows the school's own
 * course naming.
 */
export const EXCLUDED_SUBJECT_DIRS = new Set([
  '任务',
  '综合评价',
  '高中学生公共通知',
]);

export async function listMeetingSubjects() {
  let entries = [];
  try {
    entries = await fs.readdir(resolveVaultPath('yungu'), {
      withFileTypes: true,
    });
  } catch {
    return [];
  }

  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith('.') && !EXCLUDED_SUBJECT_DIRS.has(name))
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
}
