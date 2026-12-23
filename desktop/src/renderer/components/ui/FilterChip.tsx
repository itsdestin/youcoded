import React from 'react';
import { Tooltip } from './Tooltip';

/**
 * A pick-ANY filter pill (SegmentedTabs is pick-one). The lit chip's border is see-through; pinned by
 * tests/filter-chip.test.tsx.
 */

export const FILTER_CHIP_BASE = 'px-3 py-1 rounded-control text-sm transition-colors';
// A see-through border keeps a lit chip the same height as an idle one.
export const FILTER_CHIP_ACTIVE = 'bg-accent text-on-accent border border-transparent';
export const FILTER_CHIP_INACTIVE = 'bg-inset text-fg-2 hover:text-fg border border-edge hover:border-edge-dim';

export type FilterChipProps = {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  /** Layout only, never colour. */
  className?: string;
  'aria-label'?: string;
  title?: string;
  /**
   * `toggle`: a button whose LABEL changes with state, where a checkbox would announce "Most
   * recent, not checked".
   */
  kind?: 'filter' | 'toggle';
};

export function FilterChip({ active, onClick, children, className = '', title, kind = 'filter', 'aria-label': ariaLabel }: FilterChipProps) {
  const isToggle = kind === 'toggle';
  return (
    <Tooltip text={title ?? ''}>
      <button
        type="button"
        role={isToggle ? undefined : 'checkbox'}
        aria-checked={isToggle ? undefined : active}
        aria-pressed={isToggle ? active : undefined}
        aria-label={ariaLabel}
        onClick={onClick}
        className={`${FILTER_CHIP_BASE} ${active ? FILTER_CHIP_ACTIVE : FILTER_CHIP_INACTIVE} ${className}`.trim()}
      >
        {children}
      </button>
    </Tooltip>
  );
}
