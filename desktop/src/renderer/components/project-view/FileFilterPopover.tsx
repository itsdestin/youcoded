// FileFilterPopover — the dropdown behind the search pill's sliders icon: type filter, sort and,
// in the Session Drawer only, "Show deleted". Used by Project View's Files tab and the drawer.
// An anchored popover, not a modal; Esc via the shared stack. Click-outside is the PARENT's job
// (its wrapper holds the trigger too), or it would race the trigger's click and re-open.
import React, { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import type { FileTypeGroup } from '../../../shared/artifacts/categorization';
import type { FileSortKey } from './tabs/FilesTab';
import { ScreenMark } from '../../shoot-mode';

const MENU_WIDTH = 264; // w-[264px] below
import { SectionLabel } from '../ui';

const TYPE_OPTIONS: { value: FileTypeGroup; label: string }[] = [
  { value: 'document', label: 'Documents' },
  { value: 'image', label: 'Images' },
  { value: 'sheet', label: 'Spreadsheets' },
  { value: 'code', label: 'Code & configs' },
];
// No sort by type: the Type filter covers it.
const SORT_OPTIONS: { value: FileSortKey; label: string }[] = [
  { value: 'name', label: 'Name' },
  { value: 'recent', label: 'Recent' },
];

// `multi` makes an independent toggle (Type, Visibility) instead of one-of-many (Sort).
function Chip({ active, onClick, multi, children }: {
  active: boolean; onClick(): void; multi?: boolean; children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role={multi ? undefined : 'radio'}
      aria-checked={multi ? undefined : active}
      aria-pressed={multi ? active : undefined}
      onClick={onClick}
            // The theme's control corner, not a fixed pill.
      className={`px-2.5 py-1 rounded-control text-xs transition-colors ${
        active
          ? 'bg-accent text-on-accent'
          : 'bg-inset text-fg-2 hover:text-fg border border-edge hover:border-edge-dim'
      }`}
    >
      {children}
    </button>
  );
}

function Group({ label, multi, children }: { label: string; multi?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
            {/* The design guide's section heading. */}
      <SectionLabel>{label}</SectionLabel>
      <div className="flex flex-wrap gap-1.5" role={multi ? 'group' : 'radiogroup'} aria-label={label}>{children}</div>
    </div>
  );
}

export function FileFilterPopover({
  types, onTypesChange,
  sortBy, onSortBy,
  showDeleted, onShowDeleted,
  showDeletedAvailable,
  showHidden, onShowHidden,
  anchorRef,
  onClose,
}: {
    // Project View draws the menu on <body> under this element: on a phone the page's fade mask
    // stops a menu inside it from blurring what is behind, so it showed straight through. Omitted
    // in the session drawer.
  anchorRef?: React.RefObject<HTMLElement | null>;
    // Project View only; omitted, the chip is not drawn.
  showHidden?: boolean;
  onShowHidden?(v: boolean): void;
    // Multi-select; EMPTY means all types.
  types: ReadonlySet<FileTypeGroup>;
  onTypesChange(next: Set<FileTypeGroup>): void;
  sortBy: FileSortKey;
  onSortBy(v: FileSortKey): void;
    // The three "Show deleted" props are the session drawer's only.
  showDeleted?: boolean;
  onShowDeleted?(v: boolean): void;
  showDeletedAvailable: boolean;
  onClose(): void;
}) {
    // Registered later, so Esc closes this before Project View.
  useEscClose(true, onClose);

    // "Clear" resets filters only; sort is a preference.
  const filtersActive = types.size > 0 || (showDeletedAvailable && !!showDeleted) || !!showHidden;
  const clear = () => {
    onTypesChange(new Set());
    if (showDeletedAvailable) onShowDeleted?.(false);
    onShowHidden?.(false);
  };

  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    const r = anchorRef?.current?.getBoundingClientRect();
    if (!r) return;
          // Right edge under the anchor's, kept 8px inside the window.
    setPos({ top: r.bottom + 8, left: Math.max(8, Math.min(r.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8)) });
  }, [anchorRef]);
  if (anchorRef && !pos) return null;

    // Portaled at the shared panel layer, never a hardcoded z-index.
  const body = (
    <>
      <div className="scroll-mask min-h-0 overflow-y-auto scrollbar-none p-3 flex flex-col gap-3">
      <ScreenMark name="projects/files/filter" />
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-fg">Filters</span>
        {filtersActive && (
          <button
            type="button"
            className="text-xs text-fg-2 hover:text-fg transition-colors"
            onClick={clear}
          >
            Clear
          </button>
        )}
      </div>
      <Group label="Type" multi>
                {/* "All types" is the cleared state, not a member of the selection. */}
        <Chip multi active={types.size === 0} onClick={() => onTypesChange(new Set())}>
          All types
        </Chip>
        {TYPE_OPTIONS.map((o) => (
          <Chip
            key={o.value}
            multi
            active={types.has(o.value)}
            onClick={() => {
              const next = new Set(types);
              if (next.has(o.value)) next.delete(o.value); else next.add(o.value);
              onTypesChange(next);
            }}
          >
            {o.label}
          </Chip>
        ))}
      </Group>
      <Group label="Sort by">
        {SORT_OPTIONS.map((o) => (
          <Chip key={o.value} active={sortBy === o.value} onClick={() => onSortBy(o.value)}>
            {o.label}
          </Chip>
        ))}
      </Group>
            {/* Rendered only when it has a control to show. */}
      {(showDeletedAvailable || onShowHidden) && (
        <Group label="Visibility" multi>
          {showDeletedAvailable && (
            <Chip multi active={!!showDeleted} onClick={() => onShowDeleted?.(!showDeleted)}>
              Show deleted
            </Chip>
          )}
          {onShowHidden && (
            <Chip multi active={!!showHidden} onClick={() => onShowHidden(!showHidden)}>
              Show hidden files
            </Chip>
          )}
        </Group>
      )}
      </div>
    </>
  );
  if (anchorRef && pos) {
    return createPortal(
      <OverlayPanel
        layer={4}
        data-file-filter=""
        role="dialog"
        aria-label="File filters"
        className="overlay-no-drag fixed w-[264px] flex flex-col"
            // On <body> it no longer scrolls with the page, so cap its height and scroll inside.
        style={{ ...pos, maxHeight: `calc(100dvh - ${pos.top + 8}px)` }}
      >
        {body}
      </OverlayPanel>,
      document.body,
    );
  }
  return (
    <div className="layer-surface absolute right-0 top-full mt-2 w-[264px] flex flex-col z-30" role="dialog" aria-label="File filters">
      {body}
    </div>
  );
}
