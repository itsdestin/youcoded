import React from 'react';
import BrailleSpinner from '../BrailleSpinner';

/**
 * "What is this subsystem doing now", plus the one action that resolves it (Callout has no
 * action). Status dot colours are theme-independent.
 */

export type StatusTone = 'ok' | 'warn' | 'error' | 'idle' | 'busy';

const DOT: Record<Exclude<StatusTone, 'busy'>, string> = {
  ok: 'bg-green-500',
  warn: 'bg-amber-500',
  error: 'bg-destructive',
  idle: 'bg-fg-muted/40',
};

export type StatusStripProps = {
  tone?: StatusTone;
  children: React.ReactNode;
  /** What to know WHILE waiting, not an explanation of the feature. */
  detail?: React.ReactNode;
  action?: React.ReactNode;
  /** Full-width line under the words, for phone widths. */
  actionBelow?: boolean;
  className?: string;
};

export function StatusStrip({ tone = 'idle', children, detail, action, actionBelow = false, className = '' }: StatusStripProps) {
  const row = (
    <>
      <span className="shrink-0 flex items-center justify-center w-2">
        {tone === 'busy' ? (
          <BrailleSpinner size="xs" />
        ) : (
          <span className={`w-2 h-2 rounded-full ${DOT[tone]}`} aria-hidden="true" />
        )}
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-xs text-fg-2">{children}</span>
        {detail && <span className="block text-3xs text-fg-muted mt-0.5">{detail}</span>}
      </span>
    </>
  );
  if (actionBelow && action) {
    return (
      <div className={`status-strip px-3 py-2.5 rounded-lg bg-inset flex flex-col gap-2 ${className}`.trim()}>
        <div className="flex items-center gap-3">{row}</div>
        {action}
      </div>
    );
  }
  return (
    <div className={`status-strip px-3 py-2.5 rounded-lg bg-inset flex items-center gap-3 ${className}`.trim()}>
      {row}
      {action}
    </div>
  );
}
