import React from 'react';
import { FILTER_CHIP_BASE, FILTER_CHIP_ACTIVE, FILTER_CHIP_INACTIVE } from './FilterChip';
import { ChevronDown } from './ChevronDown';

/**
 * A filter pill that OPENS A MENU, with FilterChip's look plus a chevron. Lit while a filter
 * is applied through it. The caller owns the menu, click-outside and position.
 */

export type FilterMenuChipProps = {
  active: boolean;
  open: boolean;
  /** Stop propagation so an outside-click handler does not close the menu again. */
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  children: React.ReactNode;
  buttonRef?: React.Ref<HTMLButtonElement>;
  /** Layout only. */
  className?: string;
  'aria-label'?: string;
};

export function FilterMenuChip({
  active, open, onClick, children, buttonRef, className = '', 'aria-label': ariaLabel,
}: FilterMenuChipProps) {
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-label={ariaLabel}
      onClick={onClick}
      // The label truncates rather than widening the row.
      className={`${FILTER_CHIP_BASE} ${active ? FILTER_CHIP_ACTIVE : FILTER_CHIP_INACTIVE} inline-flex items-center gap-1.5 max-w-full ${className}`.trim()}
    >
      <span className="truncate">{children}</span>
      <ChevronDown
        className={`w-3 h-3 shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''} ${active ? '' : 'text-fg-muted'}`.trim()}
      />
    </button>
  );
}
