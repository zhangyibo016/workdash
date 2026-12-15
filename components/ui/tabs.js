import React from 'react';
import { cn } from '@/lib/utils';

export function Tabs({ className, children }) {
  return <div className={cn('w-full', className)}>{children}</div>;
}

export function TabsList({ className, ...props }) {
  return (
    <div
      className={cn(
        'h-scroll inline-flex h-9 max-w-full items-center overflow-x-auto rounded-full bg-[var(--bg-tertiary)] p-1 text-[var(--text-secondary)]',
        className,
      )}
      {...props}
    />
  );
}

export function TabsTrigger({ className, active = false, ...props }) {
  return (
    <button
      type="button"
      className={cn(
        'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-semibold transition-all duration-200',
        active
          ? 'bg-white text-[var(--text-primary)] shadow-[0_1px_3px_rgba(0,0,0,0.08)]'
          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
        className,
      )}
      {...props}
    />
  );
}
