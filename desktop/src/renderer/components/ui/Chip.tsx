import type { HTMLAttributes, ReactNode } from 'react';
import { Tooltip } from './Tooltip';

/**
 * The fact chip: one short fact in a row of them, all one size. Not Badge (compact record chip)
 * nor Pill (a round tinted status).
 */
export const CHIP = 'inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-2xs text-fg-2 bg-inset border border-edge-dim whitespace-nowrap';

export function Chip({ children, className = '', title, ...rest }: { children: ReactNode; className?: string } & Omit<HTMLAttributes<HTMLSpanElement>, 'className' | 'children'> & Record<`data-${string}`, unknown>) {
  const chip = <span className={`${CHIP} ${className}`.trim()} data-chip {...rest}>{children}</span>;
  // `title` renders as the app's Tooltip; always wrapped, so it never remounts.
  return <Tooltip text={title ?? ''}>{chip}</Tooltip>;
}
