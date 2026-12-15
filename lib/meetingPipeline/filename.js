import { ensureUniqueFilename } from '@/lib/vault';

export function sanitizeMeetingFilename(filename) {
  const clean = String(filename || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.endsWith('.md') ? clean : `${clean || 'Meeting Notes'}.md`;
}

export function sanitizeSubject(subject) {
  const clean = String(subject || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\.\./g, ' ')
    .replace(/\.$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean || '';
}

export async function uniqueMeetingPath(filename, subject) {
  if (subject) {
    const sanitized = sanitizeSubject(subject);
    if (sanitized) {
      const base = sanitizeMeetingFilename(filename);
      const dir = `Class Summary/${sanitized}`;
      const unique = await ensureUniqueFilename(dir, base);
      return unique;
    }
  }
  return ensureUniqueFilename('meetings', sanitizeMeetingFilename(filename));
}

export function outputFilenameFor(filename, subject) {
  const base = sanitizeMeetingFilename(filename);
  if (subject) {
    const sanitized = sanitizeSubject(subject);
    if (sanitized) {
      return `Class Summary/${sanitized}/${base}`;
    }
  }
  return `meetings/${base}`;
}
