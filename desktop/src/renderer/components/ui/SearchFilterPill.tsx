import React from 'react';

/**
 * The search field with its filter trigger docked inside; used by both file browsers and the
 * marketplace. Click-outside is the parent's job (one ref must hold trigger AND popover, or the
 * trigger re-toggles): the wrapper's ref is forwarded and the popover is `children`.
 */

function SearchGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" />
    </svg>
  );
}

function SlidersGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="21" y1="4" x2="14" y2="4" /><line x1="10" y1="4" x2="3" y2="4" />
      <line x1="21" y1="12" x2="12" y2="12" /><line x1="8" y1="12" x2="3" y2="12" />
      <line x1="21" y1="20" x2="16" y2="20" /><line x1="12" y1="20" x2="3" y2="20" />
      <line x1="14" y1="2" x2="14" y2="6" /><line x1="8" y1="10" x2="8" y2="14" />
      <line x1="16" y1="18" x2="16" y2="22" />
    </svg>
  );
}

export type SearchFilterPillProps = {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  /** The placeholder is not a label. */
  inputAriaLabel: string;
  /** Filters beyond the default view, for the badge. */
  activeFilters?: number;
  filterOpen?: boolean;
  /** Omit for no trigger. */
  onToggleFilter?: () => void;
  filterLabel?: string;
  className?: string;
  children?: React.ReactNode;
};

export const SearchFilterPill = React.forwardRef<HTMLDivElement, SearchFilterPillProps>(
  function SearchFilterPill(
    {
      value, onChange, placeholder, inputAriaLabel,
      activeFilters = 0, filterOpen = false, onToggleFilter,
      filterLabel: idleLabel = 'Filter and sort', className = '', children,
    },
    ref,
  ) {
    const filterLabel = activeFilters > 0 ? `Filters (${activeFilters} active)` : idleLabel;
    // Without a trigger the right inset matches the left.
    const hasTrigger = !!onToggleFilter;
    return (
      <div ref={ref} className={`relative ${className}`.trim()}>
        <div className={`flex items-center gap-2 bg-inset border border-edge rounded-control pl-3 ${hasTrigger ? 'pr-1' : 'pr-3'} py-1 w-full focus-within:border-accent`}>
          <span className="text-fg-muted shrink-0"><SearchGlyph /></span>
          <input
            type="text"
            placeholder={placeholder}
            aria-label={inputAriaLabel}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="bg-transparent outline-none text-sm-tight text-fg w-full min-w-0 placeholder:text-fg-muted"
          />
          {value && <button
            type="button"
            // Keeps the cursor in the box (and a phone's keyboard up) rather than dropping focus with the button.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onChange('')}
            aria-label="Clear search"
            className="coarse-hit shrink-0 px-1 text-fg-muted hover:text-fg"
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>}
          {hasTrigger && <button
            type="button"
            className={`shrink-0 relative w-7 h-7 rounded-control inline-flex items-center justify-center transition-colors ${
              filterOpen || activeFilters > 0
                ? 'text-fg bg-well'
                : 'text-fg-muted hover:text-fg hover:bg-well'
            }`}
            onClick={onToggleFilter}
            aria-expanded={filterOpen}
            aria-label={filterLabel}
          >
            <SlidersGlyph />
            {activeFilters > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-[15px] h-[15px] px-0.5 rounded-full bg-accent text-on-accent text-3xs font-medium leading-[15px] text-center">
                {activeFilters}
              </span>
            )}
          </button>}
        </div>
        {children}
      </div>
    );
  },
);
