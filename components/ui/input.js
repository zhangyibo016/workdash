import React from 'react';
import { cn } from '@/lib/utils';

export const Input = React.forwardRef(function Input({ className, type = 'text', ...props }, ref) {
  return (
    <input
      ref={ref}
      type={type}
      className={cn(
        'flex h-9 w-full rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-1.5 text-sm text-[var(--text-primary)] outline-none transition-all',
        'placeholder:text-[var(--text-tertiary)]',
        'focus:border-[var(--accent)] focus:bg-[var(--input-bg)] focus:ring-2 focus:ring-[var(--accent-muted)]',
        className
      )}
      {...props}
    />
  );
});
