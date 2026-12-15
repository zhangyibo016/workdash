'use client';

import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { cn } from '@/lib/utils';

const ToastContext = createContext(null);

const VARIANTS = {
  info: {
    icon: Info,
    ring: 'border-[color:color-mix(in_srgb,var(--outline)_22%,transparent)]',
    iconClass: 'text-[var(--text-secondary)]',
  },
  success: {
    icon: CheckCircle2,
    ring: 'border-[color:color-mix(in_srgb,var(--tertiary-fixed)_45%,transparent)]',
    iconClass: 'text-[var(--tertiary-fixed)]',
  },
  error: {
    icon: AlertTriangle,
    ring: 'border-[color:color-mix(in_srgb,var(--error)_55%,transparent)]',
    iconClass: 'text-[var(--error)]',
  },
};

const DEFAULT_DURATION = 4000;

let nextId = 0;

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const timersRef = useRef(new Map());

  const clearTimer = useCallback((id) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const dismiss = useCallback(
    (id) => {
      clearTimer(id);
      // 先标记为「正在退场」，等退场动画跑完再真正摘掉。
      // 直接删会让元素凭空消失 —— 退场那一下就没了。
      setToasts((current) =>
        current.map((t) => (t.id === id ? { ...t, leaving: true } : t)),
      );
      const leaveTimer = setTimeout(() => {
        setToasts((current) => current.filter((t) => t.id !== id));
      }, 180);
      timersRef.current.set(`leave-${id}`, leaveTimer);
    },
    [clearTimer],
  );

  const startTimer = useCallback(
    (id, duration) => {
      clearTimer(id);
      if (!duration) return;
      const timer = setTimeout(() => dismiss(id), duration);
      timersRef.current.set(id, timer);
    },
    [clearTimer, dismiss],
  );

  const toast = useCallback(
    ({
      title,
      description,
      variant = 'info',
      duration = DEFAULT_DURATION,
      action,
    }) => {
      const id = `toast-${++nextId}`;
      setToasts((current) => [
        ...current.slice(-3),
        { id, title, description, variant, action, leaving: false },
      ]);
      startTimer(id, duration);
      return id;
    },
    [startTimer],
  );

  const value = useMemo(
    () => ({
      toast,
      success: (opts) => toast({ ...opts, variant: 'success' }),
      error: (opts) => toast({ ...opts, variant: 'error', duration: 6000 }),
      dismiss,
    }),
    [toast, dismiss],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <ToastViewport
        toasts={toasts}
        onDismiss={dismiss}
        onPause={(id) => clearTimer(id)}
        onResume={(id, duration) => startTimer(id, duration)}
      />
    </ToastContext.Provider>
  );
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used inside <ToastProvider>');
  }
  return context;
}

function ToastViewport({ toasts, onDismiss, onPause, onResume }) {
  if (toasts.length === 0) return null;

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[var(--z-toast)] flex flex-col items-center gap-2 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
      role="region"
      aria-label="Notifications"
    >
      {toasts.map((item) => {
        const config = VARIANTS[item.variant] || VARIANTS.info;
        const Icon = config.icon;
        return (
          <div
            key={item.id}
            role={item.variant === 'error' ? 'alert' : 'status'}
            onMouseEnter={() => onPause(item.id)}
            onMouseLeave={() =>
              onResume(item.id, item.duration ?? DEFAULT_DURATION)
            }
            className={cn(
              'animate-toast-in pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-2xl material-float border border-black/[0.08] px-4 py-3',
              config.ring,
              item.leaving && 'animate-toast-out',
            )}
          >
            <Icon
              size={17}
              className={cn('mt-0.5 shrink-0', config.iconClass)}
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-[var(--text-primary)]">
                {item.title}
              </p>
              {item.description && (
                <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                  {item.description}
                </p>
              )}
            </div>
            {item.action && (
              <button
                type="button"
                onClick={() => {
                  item.action.onClick?.();
                  onDismiss(item.id);
                }}
                className="shrink-0 rounded-md px-2 py-1 text-xs font-semibold text-[var(--accent)] transition-colors hover:bg-[var(--surface-container-highest)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              >
                {item.action.label}
              </button>
            )}
            <button
              type="button"
              onClick={() => onDismiss(item.id)}
              aria-label="Dismiss notification"
              className="shrink-0 rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-container-highest)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
