/**
 * lib/fetch/store.js — one capture, from source to indexed vault note.
 *
 * Shared by POST /api/fetch (the dialog) and lib/fetch/scheduler.js (自动抓取),
 * so the write → index → commit → sync chain cannot drift between a manual run
 * and an unattended one. Everything that can fail in a user-visible way throws
 * CaptureError with a Chinese message and an HTTP status; the caller decides
 * whether that becomes a toast or a log line.
 *
 * Mirrors POST /api/ideas: Markdown through lib/vault, index it, then ask the
 * external gbrain indexer to re-sync. Whether the note is also committed to the
 * vault's git repo is the 抓取设置 console's call (`commitAfterCapture`) — see
 * lib/vaultGit.js for why a capture is committed with its own paths only.
 */

import matter from 'gray-matter';
import { indexFile } from '@/lib/indexer';
import { triggerGbrainSync } from '@/lib/gbrainSync';
import { resolveVaultPath, writeNote } from '@/lib/vault';
import { commitNote } from '@/lib/vaultGit';
import { capture } from './index.js';
import { CaptureError } from './errors.js';
import { resolveTargetPath } from './paths.js';
import { loadSettings } from './settings.js';

/**
 * @param {{source: string, [key: string]: unknown}} payload - source id plus
 *   that source's fields. Saved defaults are merged in first, so an omitted
 *   field means "use what the console stored".
 * @returns {Promise<{path: string, absolutePath: string, title: string,
 *   source: string, dir: string, count: number, notes: Array<object>,
 *   commit: object|null}>} the newest note's receipt plus the whole batch;
 *   `count` is 1 for every single-note source.
 */
export async function captureToVault(payload = {}) {
  const settings = await loadSettings();

  // The console owns the gate: a source switched off cannot be captured even by
  // a hand-crafted request, and its saved parameters pre-fill the run.
  const sourceId = String(payload?.source || '');
  const entry = settings.sources[sourceId] || {};
  if (entry.enabled === false) {
    throw new CaptureError(
      `「${sourceId}」已在抓取设置里关闭，去抓取设置打开它`,
      { status: 409 },
    );
  }

  const captured = await capture({ ...entry.params, ...payload });
  // One source may hand back several notes (钉钉 writes a page per conversation
  // per day). Each becomes its own file, then they share one commit and one sync
  // nudge, so the batch lands as a single unit in git and in the brain.
  const results = Array.isArray(captured) ? captured : [captured];
  if (results.length === 0) {
    throw new CaptureError('这个来源这次没有产出任何笔记', { status: 404 });
  }

  const notes = [];
  for (const result of results) {
    // A source that keeps cumulative pages names the file it wants rewritten;
    // lib/fetch/paths.js is what decides whether that request is honoured.
    const relativePath = await resolveTargetPath(result);
    await writeNote(
      relativePath,
      matter.stringify(result.body, result.frontmatter),
    );
    // Indexing is best-effort. The Markdown is already on disk, the app's own
    // watcher indexes it, and the same chain also runs from a host-side runner
    // that has no database at all — a DB hiccup must not turn a successful
    // capture into a failed one.
    await indexFile(relativePath).catch((error) => {
      console.warn(
        `[capture] 已写入 ${relativePath}，但没进 WorkDash 索引：${error?.message || error}`,
      );
    });
    notes.push({
      path: relativePath,
      // The Files panel browses through the Hermes gateway, which rejects
      // relative paths ("Path must be absolute"), so the client needs the
      // vault-root-resolved path to jump to the new note.
      absolutePath: resolveVaultPath(relativePath),
      title: result.title,
      source: result.source,
      dir: result.dir,
    });
  }

  // One switch decides whether a capture commits, and it also decides whether a
  // deleted note can ever be pruned out of the brain. Only the files just written
  // go into the commit, so a concurrent `git add` elsewhere cannot be swept in.
  const commit =
    settings.commitAfterCapture === true
      ? await commitNote(
          notes.map((note) => note.path),
          notes.length === 1
            ? `capture(${notes[0].source}): ${notes[0].title}`
            : `capture(${notes[0].source}): ${notes.length} 条笔记 · ${results[0].frontmatter?.Scope || ''}`.trim(),
        )
      : null;

  triggerGbrainSync(`capture-${notes[0].source}`);

  return {
    ...notes[0],
    count: notes.length,
    notes,
    commit,
  };
}
