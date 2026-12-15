/**
 * lib/vaultGit.js — commit exactly one note the app just wrote.
 *
 * Why this exists: gbrain's sync imports uncommitted files (`include_working_tree`)
 * but detects *deletions* from git history. Measured against the live vault: a
 * committed delete prunes the page, while deleting a file that was never
 * committed leaves the row live and searchable. So a vault nobody commits
 * accumulates ghost pages once notes are removed or renamed. Committing at
 * capture time closes that hole; it is opt-in from the Files panel's 抓取 dialog,
 * not an environment variable.
 *
 * Two safety properties, both load-bearing:
 *  - Only the captured path is ever staged or committed. `git add -A` would
 *    sweep whatever else is dirty in the user's vault, and a bare `git commit`
 *    would absorb their pre-staged work under a machine-authored message.
 *  - A commit failure never fails the capture: the note is already written and
 *    indexed, so callers report the commit outcome alongside the success.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import config from '@/lib/config';

const execFileAsync = promisify(execFile);

const GIT_PATH = process.env.GIT_PATH || 'git';
const GIT_TIMEOUT_MS = 15_000;

/**
 * Run git inside the vault with a normalized result: non-zero exits are data,
 * not thrown errors, because callers distinguish "nothing staged" (exit 1 from
 * `diff --quiet`) from real failures.
 * @param {string[]} args
 */
async function runGit(args) {
  if (!config.vaultPath) {
    return { code: -1, stdout: '', stderr: 'VAULT_PATH 未设置' };
  }
  try {
    const { stdout } = await execFileAsync(
      GIT_PATH,
      ['-C', config.vaultPath, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        env: { ...process.env, HOME: process.env.HOME || '/root' },
      },
    );
    return { code: 0, stdout: String(stdout || '').trim(), stderr: '' };
  } catch (error) {
    const stderr = String(error?.stderr || error?.message || '')
      .trim()
      .split('\n')[0];
    if (error?.killed) {
      return {
        code: -1,
        stdout: '',
        stderr: `git ${args[0]} 超时（${GIT_TIMEOUT_MS}ms）`,
      };
    }
    return {
      code: Number.isInteger(error?.code) ? error.code : -1,
      stdout: String(error?.stdout || '').trim(),
      stderr,
    };
  }
}

/** Turn a git stderr into something the panel can act on. */
function explain(stderr) {
  const text = stderr || '未知 git 错误';
  if (/index\.lock/.test(text)) {
    return 'vault 里有另一个 git 操作在跑（index.lock），稍后再试';
  }
  if (/Please tell me who you are|identity unknown/i.test(text)) {
    return 'vault 仓库没配 git 身份，先在里面执行 git config user.name / user.email';
  }
  if (/not a git repository/i.test(text)) {
    return 'vault 目录不是 git 仓库';
  }
  if (/does not match any file\(s\) known to git|pathspec/i.test(text)) {
    return '要提交的文件不在 vault 里，路径可能被改动过';
  }
  return text.slice(0, 200);
}

/**
 * Cheap capability probe for the dialog: is the vault a git repo, and on which
 * branch? Reported so the UI can show an honest switch instead of a toggle that
 * can only fail.
 * @returns {Promise<{isRepo: boolean, branch?: string, reason?: string, detail?: string}>}
 */
export async function inspectVaultRepo() {
  if (!config.vaultPath) {
    return { isRepo: false, reason: 'vault_path_unset' };
  }
  const probe = await runGit(['rev-parse', '--is-inside-work-tree']);
  if (probe.code !== 0 || probe.stdout !== 'true') {
    return {
      isRepo: false,
      reason: 'not_a_git_repo',
      detail: explain(probe.stderr),
    };
  }
  const branch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  return { isRepo: true, branch: branch.code === 0 ? branch.stdout : '' };
}

/**
 * Commit one vault-relative path.
 * @param {string} relativePath - Path relative to the vault root, e.g. 'inbox/web/x.md'
 * @param {string} message
 * @returns {Promise<{ok: boolean, hash?: string, skipped?: string, stage?: string, error?: string}>}
 */
export async function commitNote(paths, message) {
  const list = (Array.isArray(paths) ? paths : [paths])
    .map((entry) => String(entry || '').trim())
    .filter(Boolean);
  if (!list.length)
    return { ok: false, stage: 'args', error: '没有要提交的文件' };

  const add = await runGit(['add', '--', ...list]);
  if (add.code !== 0) {
    return { ok: false, stage: 'add', error: explain(add.stderr) };
  }

  // `diff --cached --quiet` exits 0 when nothing is staged for these paths, i.e.
  // the capture rewrote identical bytes. Report it as a skip, not a failure.
  const staged = await runGit(['diff', '--cached', '--quiet', '--', ...list]);
  if (staged.code === 0) {
    return { ok: true, skipped: 'unchanged' };
  }

  // Pathspec form on purpose: without it this commit would also include any
  // unrelated changes the user had already staged. Several paths stay in one
  // commit so a multi-note capture (钉钉 makes one page per conversation) is
  // atomic in the history instead of N half-states.
  const commit = await runGit(['commit', '-m', message, '--', ...list]);
  if (commit.code !== 0) {
    return { ok: false, stage: 'commit', error: explain(commit.stderr) };
  }

  const hash = await runGit(['rev-parse', '--short', 'HEAD']);
  return { ok: true, hash: hash.code === 0 ? hash.stdout : '' };
}
