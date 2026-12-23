// Phone-width home for the Resume browser's filters: the desktop's own chips,
// handed in by the parent, in a popover. Portaled and positioned by the parent
// (`anchor`) because the Resume panel clips overflow; the parent owns
// click-outside.
import React from 'react';
import { useEscClose } from '../hooks/use-esc-close';

export const ResumeFilterPopover = React.forwardRef<HTMLDivElement, {
  anchor: { top: number; right: number };
  /** Whether Clear has anything to clear (the order is a preference, not a filter). */
  filtersActive: boolean;
  onClear(): void;
  onClose(): void;
  /** The chips row the desktop layout renders under the search box. */
  children: React.ReactNode;
}>(function ResumeFilterPopover({ anchor, filtersActive, onClear, onClose, children }, ref) {
  useEscClose(true, onClose);
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Filters"
      className="layer-surface w-[min(320px,calc(100vw-1rem))] p-3 flex flex-col gap-3"
      style={{ position: 'fixed', top: anchor.top, right: anchor.right, zIndex: 60 }}
    >
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-fg">Filters</span>
        {filtersActive && (
          <button
            type="button"
            className="text-xs text-fg-2 hover:text-fg transition-colors"
            onClick={onClear}
          >
            Clear
          </button>
        )}
      </div>
      {children}
    </div>
  );
});
