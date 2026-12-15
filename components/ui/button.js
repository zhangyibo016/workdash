import React from 'react';
import { cn } from '@/lib/utils';

const variants = {
  default:
    'bg-[var(--btn-primary-bg)] text-[var(--btn-primary-text)] shadow-[var(--shadow-sm)] hover:bg-[var(--btn-primary-hover)]',
  secondary:
    'bg-[var(--btn-secondary-bg)] text-[var(--text-primary)] hover:bg-[var(--btn-secondary-hover)]',
  ghost:
    'text-[var(--text-secondary)] hover:bg-[var(--btn-ghost-hover)] hover:text-[var(--text-primary)]',
  outline:
    'border border-[var(--btn-outline-border)] text-[var(--text-primary)] hover:bg-[var(--btn-outline-hover)]',
  destructive: 'bg-[var(--error)] text-white hover:bg-[#e0342b]',
};

const sizes = {
  default: 'h-9 px-4 py-2 text-sm',
  sm: 'h-8 px-3 text-xs',
  lg: 'h-10 px-6 text-sm',
  icon: 'h-9 w-9',
};

export function Button({
  className,
  variant = 'default',
  size = 'default',
  type = 'button',
  ...props
}) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex cursor-pointer items-center justify-center gap-2 rounded-[10px] font-medium transition-all',
        'active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--background)]',
        variants[variant],
        sizes[size],
        className
      )}
      {...props}
    />
  );
}
