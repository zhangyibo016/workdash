'use client';

import { cn } from '@/lib/utils';

const COLORS = [
  '#0089FF',
  '#00B42A',
  '#FF7D00',
  '#F53F3F',
  '#722ED1',
  '#0FC6C2',
  '#3491FA',
  '#F5319D',
  '#7CB305',
  '#FF9A2E',
];

function pickColor(name) {
  let hash = 0;
  const text = String(name || '');
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return COLORS[hash % COLORS.length];
}

function initials(name) {
  const text = String(name || '').trim();
  if (!text) return '?';
  if (/[\u4e00-\u9fa5]/.test(text[0])) return text[0];
  const words = text.split(/\s+/).filter(Boolean);
  if (
    words.length >= 2 &&
    /^[a-zA-Z]/.test(words[0]) &&
    /^[a-zA-Z]/.test(words[1])
  ) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return text[0].toUpperCase();
}

export default function DingTalkAvatar({ name, size = 36, className }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center rounded-md font-medium text-white',
        className,
      )}
      style={{
        width: size,
        height: size,
        backgroundColor: pickColor(name),
        fontSize: Math.round(size * 0.42),
      }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}
