/**
 * lib/files/vaultWrite.js — shared guards for the vault upload / mkdir /
 * delete API routes. Paths arriving from the browser are normalized, must
 * not point into hidden or protected areas the file browser never lists
 * (Secrets/, dot segments), and must stay inside the vault root — which
 * resolveVaultPath() enforces by throwing on escapes.
 */

/** Normalize a client vault path: posix separators, no leading/trailing slashes. */
export function normalizeVaultPath(value) {
  if (!value) return '';
  return String(value)
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

/**
 * True when a normalized relative path points into territory the browser
 * hides (Secrets/, dot segments) — mirrors the download route guards and
 * SKIP_PATTERNS in lib/vault.js.
 */
export function isBlockedVaultPath(relativePath) {
  if (!relativePath) return false;
  return (
    relativePath === 'Secrets' ||
    relativePath.startsWith('Secrets/') ||
    /(^|\/)\./.test(relativePath)
  );
}

/**
 * Sanitize a client-supplied basename for uploads/folder names: no directory
 * components, no filesystem-hostile or hidden names. Returns '' when nothing
 * usable remains.
 */
export function sanitizeVaultBasename(name) {
  return (
    String(name || '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '')
  );
}
