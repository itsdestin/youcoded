import type { ReactNode } from 'react';

/**
 * A small STATIC label (count, record, tag), not a control. Square-ish (`sm`), since
 * rounded-full reads as a button. No coloured variant: coloured small text fails light themes.
 */
export interface BadgeProps {
  children: ReactNode;
  /** Announced instead of the text when it is ambiguous ("4W - 2L"). */
  label?: string;
  className?: string;
}

export function Badge({ children, label, className = '' }: BadgeProps) {
  return (
    <span
      // tabular-nums: no jitter down a list.
      className={`inline-flex items-center shrink-0 rounded-sm border border-edge-dim bg-inset
        px-1.5 py-0.5 text-3xs leading-none text-fg-2 tabular-nums ${className}`}
      {...(label ? { 'aria-label': label, role: 'img' } : {})}
    >
      {children}
    </span>
  );
}
