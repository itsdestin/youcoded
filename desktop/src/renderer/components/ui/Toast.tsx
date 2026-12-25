import React, { useEffect, useRef } from 'react';
import { OverlayPanel } from '../overlays/Overlay';
import { Button } from './Button';
import { useToastBottom } from '../../hooks/useToastClearance';

/** Transient feedback; the dismiss timer lives here so call sites cannot leak one. */

type ToastTone = 'default' | 'error';

/** `primary` is the filled one; drawn left to right. */
export type ToastAction = { label: string; onClick: () => void; primary?: boolean };

export type ToastProps = {
  message: React.ReactNode;
  /**
   * One action in a `pointer-events-auto` slot: the body is click-through, so a button in
   * `message` would be dead.
   */
  action?: React.ReactNode;
  /** Used when `action` is absent. */
  actions?: ToastAction[];
  onDismiss: () => void;
  tone?: ToastTone;
  /**
   * global: above the input bar. anchored: above its relative parent. stacked: inside
   * <FloatingNotices>' column, so two never overlap.
   */
  variant?: 'global' | 'anchored' | 'stacked';
  /** null = explicit dismiss only. */
  durationMs?: number | null;
  /** Outlined Dismiss button, leftmost. */
  dismissible?: boolean;
  /** Muted words after the message. */
  footnote?: string;
};

export function Toast({
  message,
  action,
  actions,
  onDismiss,
  tone = 'default',
  variant = 'global',
  durationMs = 3000,
  dismissible = false,
  footnote,
}: ToastProps) {
  const toastBottom = useToastBottom();
  // A ref: App passes a fresh onDismiss every render, which as a dep restarted the timer
  // forever.
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  useEffect(() => {
    if (durationMs == null) return;
    const id = setTimeout(() => onDismissRef.current(), durationMs);
    return () => clearTimeout(id);
    // A new message gets a full window.
  }, [message, durationMs]);
  // Outlined first, filled last.
  const ordered = actions ? [...actions.filter((x) => !x.primary), ...actions.filter((x) => x.primary)] : [];

  return (
    <OverlayPanel
      layer={4}
      role="status"
      aria-live="polite"
      className={[
        'flex items-center gap-2 px-4 py-2 text-sm text-fg pointer-events-none',
        variant === 'stacked'
          ? 'relative flex-wrap gap-y-2 max-w-full'
          : variant === 'global'
          // A short notice keeps its button beside the text; a long one drops buttons to their own
          // right-aligned row.
          ? 'fixed left-1/2 -translate-x-1/2 flex-wrap gap-y-2'
          : 'absolute bottom-full right-0 mb-1 whitespace-nowrap',
      ].join(' ')}
      // Radius set inline: .layer-surface's unlayered radius beats a `rounded-lg` class.
      style={{
        borderRadius: 'var(--radius-lg)',
        // Sits above the message box (useToastClearance), 4rem where there is none. max-content, or
        // left:50% limits it to half the window.
        ...(variant === 'global' ? { bottom: toastBottom, width: 'max-content', maxWidth: 'calc(100vw - 2rem)' } : null),
      }}
    >
      <span className="flex items-center gap-2 min-w-0">
        {tone === 'error' && (
          <span className="w-1.5 h-1.5 rounded-full bg-destructive shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0">{message}{footnote && <span className="text-fg-muted shrink-0"> · {footnote}</span>}</span>
      </span>
      {action && <span className="pointer-events-auto shrink-0 ml-auto">{action}</span>}
      {!action && (ordered.length > 0 || dismissible) && (
        <span className="pointer-events-auto shrink-0 flex items-center gap-1.5 ml-auto">
          {dismissible && <Button variant="secondary" size="sm" onClick={() => onDismissRef.current()}>Dismiss</Button>}
          {ordered.map((x) => (
            <Button key={x.label} variant={x.primary ? 'primary' : 'secondary'} size="sm" onClick={x.onClick}>{x.label}</Button>
          ))}
        </span>
      )}
    </OverlayPanel>
  );
}
