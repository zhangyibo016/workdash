import React from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';

export const Select = React.forwardRef(function Select({ className, wrapperClassName, children, ...props }, ref) {
  return (
    <div className={cn('relative', wrapperClassName ?? 'w-full')}>
      <select
        ref={ref}
        className={cn(
          'flex h-9 w-full appearance-none rounded-lg border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-1.5 pr-8 text-sm text-[var(--text-primary)] outline-none transition-all',
          'focus:bg-[var(--input-bg)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent-muted)]',
          className
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDown
        size={14}
        className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
        aria-hidden="true"
      />
    </div>
  );
});
