import React from 'react';
import { cn } from '@/lib/utils';

export const Textarea = React.forwardRef(function Textarea({ className, ...props }, ref) {
  return (
    <textarea
      ref={ref}
      className={cn(
        'min-h-24 w-full rounded-md border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-2 text-sm text-[var(--text-primary)] outline-none transition-all',
        'placeholder:text-[var(--text-tertiary)]',
        'focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent-muted)]',
        className
      )}
      {...props}
    />
  );
});
