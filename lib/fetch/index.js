/**
 * lib/fetch/index.js — registry for Files-panel capture sources.
 *
 * Every source exports the same shape: `meta` (id/label/dir/fields plus `slow`
 * for anything that shells out to a CLI and `auto` for anything the scheduler
 * can run unattended from its saved parameters, used to build the dialog, the
 * console and the endpoint's GET response) and `capture(params)` (fetch +
 * convert, returning `{title, dir, source, frontmatter, body}`). The API route
 * stays source-agnostic, so a new source is one file under sources/
 * plus one entry in SOURCES below.
 *
 * web reads the open web over HTTP; dingtalk/mail/meeting shell out to the
 * host's `dws` CLI (see lib/fetch/sources/dws.js) and need DingTalk auth; yungu
 * reads the cloud-campus collector's snapshot (~/yungu-data/tasks.json) and
 * needs ~/.yungu/session.json. Each source declares `slow` when its capture is
 * measured in tens of seconds so the dialog can say so.
 */

import * as dingtalk from './sources/dingtalk.js';
import * as mail from './sources/mail.js';
import * as meeting from './sources/meeting.js';
import * as web from './sources/web.js';
import * as yungu from './sources/yungu.js';
import * as yunguCourseware from './sources/yungu-courseware.js';
import * as yunguSnapshot from './sources/yungu-snapshot.js';
import { CaptureError } from './errors.js';

// Insertion order is the dialog's source order: web first (no prerequisites),
// then the dws sources, then yungu (the two 云谷 sources; 作业 reads the
// collector's snapshot while 课件 reads the platform live).
const SOURCES = {
  web,
  dingtalk,
  mail,
  meeting,
  yungu,
  'yungu-courseware': yunguCourseware,
  'yungu-snapshot': yunguSnapshot,
};

/**
 * Source descriptors, used to build both the capture dialog and the settings
 * console. `meta.auto` marks the sources the scheduler can run unattended.
 * @returns {Array<object>}
 */
export function listSources() {
  return Object.values(SOURCES).map(({ meta }) => meta);
}

/** Queue tail for capture(); every run starts after the previous one settles. */
let captureQueue = Promise.resolve();

/**
 * Run one source's capture.
 * @param {{source?: string} & Record<string, unknown>} params
 * @returns {Promise<object|object[]>} one note, or several when the source
 *   splits the capture into pages (see lib/fetch/sources/dingtalk.js). Callers
 *   must accept both shapes.
 */
export async function capture({ source, ...params } = {}) {
  // Serialized: 自动抓取 and a manual run share one vault and one page index. If
  // they overlapped, both would read the index before either wrote, and each
  // would decide it was creating a brand-new page — the duplicate-file failure
  // this source is meant to avoid. Queue them instead of racing them.
  const run = captureQueue.then(
    () => runCapture(source, params),
    () => runCapture(source, params),
  );
  captureQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function runCapture(source, params) {
  const key = String(source || '').trim();
  const adapter = SOURCES[key];
  if (!adapter) {
    throw new CaptureError(
      `未知的抓取来源：${key || '(空)'}。可用：${Object.keys(SOURCES).join(', ')}`,
    );
  }

  const result = await adapter.capture(params);
  // An adapter may produce one note or several (钉钉 makes a page per
  // conversation). Everything downstream treats both the same way, so the
  // registry normalizes the shape here rather than in each caller.
  return Array.isArray(result)
    ? result.map(withSingleLineMetadata)
    : withSingleLineMetadata(result);
}

/**
 * Normalize the metadata that accompanies a captured note: every string is
 * collapsed onto one line, and the type is emitted under both key conventions.
 *
 * `title` becomes a filename and each frontmatter value is written as a YAML
 * scalar, so one stray newline — from an HTML <title>, a pasted multi-line KQL
 * query, or a meeting name with a line break — would either produce a broken
 * path or make gray-matter throw on the whole note. Bodies are untouched: they
 * are Markdown and are meant to keep their line breaks.
 *
 * @param {{title?: string, frontmatter?: object} & Record<string, unknown>} result
 */
export function withSingleLineMetadata(result) {
  const inline = (value) =>
    typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value;

  const title = inline(result?.title) || 'Untitled';
  const frontmatter = Object.fromEntries(
    Object.entries(result?.frontmatter || {}).map(([key, value]) => [
      key,
      key === 'title' ? title : inline(value),
    ]),
  );
  frontmatter.title = title;

  // `type` (lowercase) is the canonical key for both WorkDash and gbrain.
  // Accept a legacy capital `Type` from older writers, but emit only lowercase
  // so new notes never carry both keys again.
  if (typeof frontmatter.Type === 'string') {
    if (!frontmatter.type) frontmatter.type = frontmatter.Type;
    delete frontmatter.Type;
  }

  return { ...result, title, frontmatter };
}

export { CaptureError };
