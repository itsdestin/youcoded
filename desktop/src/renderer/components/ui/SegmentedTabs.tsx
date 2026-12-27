import React from 'react';
import { FOCUS_RING } from './Button';
import { CARD_LEVEL_1, CARD_LEVEL_2 } from './cardLevels';
import { Tooltip } from './Tooltip';

/** Tab rows, one active-state recipe; inactive tabs are transparent. Filters are chips, not tabs. */

type SegmentedTab = {
  id: string;
  label: React.ReactNode;
  /** An option that cannot be picked stays visible and greyed, with `title` saying why. */
  disabled?: boolean;
  title?: string;
};

export type SegmentedTabsProps = {
  tabs: readonly SegmentedTab[];
  value: string;
  onChange: (id: string) => void;
  /**
   * bare: a plain row. contained: a trough with equal-width tabs. pill: one layer-surface pill
   * (Projects, Library, Marketplace). nested: the trough on CARD_LEVEL_2, for inside a level-1
   * card, whose background `contained` would reuse.
   */
  variant?: 'bare' | 'contained' | 'pill' | 'nested';
  /** Taller segments, to match a taller neighbour. Ignored by `pill`. */
  tall?: boolean;
  /** For many short options: tabs sized to their words, so a seven-option row does not run off. */
  snug?: boolean;
  'aria-label'?: string;
  className?: string;
};

// Theme control corner; the pill container adds its 2px inset so corners stay concentric.
const TAB_BASE = `px-3 py-1.5 rounded-control text-xs font-medium transition-colors ${FOCUS_RING}`;
const TAB_ACTIVE = 'bg-accent text-on-accent';
const TAB_INACTIVE = 'text-fg-2 hover:bg-inset';

// The same pill recipe as ProjectView's segmented control; w-fit so it hugs its segments.
const PILL_CONTAINER = 'w-fit flex items-center gap-0.5 p-0.5 layer-surface !rounded-control-group';
const PILL_TAB_BASE = `shrink-0 px-3 py-1 rounded-control text-sm font-medium inline-flex items-center justify-center gap-1.5 transition-colors ${FOCUS_RING}`;
const PILL_TAB_INACTIVE = 'text-fg-2 hover:text-fg hover:bg-inset';

export function SegmentedTabs({
  tabs,
  value,
  onChange,
  variant = 'bare',
  tall = false,
  snug = false,
  className = '',
  'aria-label': ariaLabel,
}: SegmentedTabsProps) {
  const onKeyDown = (e: React.KeyboardEvent) => {
    const delta = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (delta === 0) return;
    e.preventDefault();
    const i = tabs.findIndex((t) => t.id === value);
    if (i === -1) return;
    for (let step = 1; step < tabs.length; step++) {
      const next = tabs[(i + delta * step + tabs.length * step) % tabs.length];
      if (!next.disabled) {
        onChange(next.id);
        // Focus follows the choice, so its ring is not left on the old tab (scrolling is the row's own job).
        (e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]')[tabs.indexOf(next)]?.focus({ preventScroll: true });
        return;
      }
    }
  };

  const pill = variant === 'pill';
  // One tab stop. If the active tab is disabled, the first enabled one takes it.
  const stopId = tabs.find((t) => t.id === value && !t.disabled)?.id ?? tabs.find((t) => !t.disabled)?.id;

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={[
        pill
          ? PILL_CONTAINER
          : variant === 'contained'
            ? `flex gap-1 p-1 ${CARD_LEVEL_1}` // a first-level box like any other
            : variant === 'nested'
              ? `flex gap-1 p-1 ${CARD_LEVEL_2}`
              : 'flex gap-2',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      // A control in a header casts no panel shadow.
      style={pill ? { boxShadow: 'none' } : undefined}
    >
      {tabs.map((tab) => {
        const active = tab.id === value;
        return (
          <Tooltip key={tab.id} text={tab.title ?? ''}>
            <button
              type="button"
              role="tab"
              aria-selected={active}
              // Roving tabindex.
              tabIndex={tab.id === stopId ? 0 : -1}
              disabled={tab.disabled}
              onClick={() => { if (!tab.disabled) onChange(tab.id); }}
              className={[
                // flex-1 sets equal widths; px-1 lets five short words fit a 420px popup.
                pill
                  ? PILL_TAB_BASE
                  // Height is an option here because the primitive owns its spacing (design lint no-restyle).
                  : (variant === 'contained' ? TAB_BASE.replace('px-3', 'px-1 min-w-0') : snug ? TAB_BASE.replace('px-3', 'px-1.5 whitespace-nowrap') : TAB_BASE).replace('py-1.5', tall ? 'py-2' : 'py-1.5'),
                // nested's trough IS bg-inset, so hover uses the inside-a-pill step (styles/motion.css).
                active ? TAB_ACTIVE : tab.disabled ? 'text-fg-faint cursor-not-allowed' : pill ? PILL_TAB_INACTIVE : variant === 'nested' ? 'text-fg-2 on-inset-control' : TAB_INACTIVE,
                snug ? 'flex-auto' : variant === 'contained' || variant === 'nested' ? 'flex-1' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {tab.label}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

/** A number beside a tab's words. WHY not muted on the picked tab: grey on the accent fill cannot be read. */
export function TabCount({ count, active }: { count: number | null; active: boolean }) {
  return <span className={`text-2xs shrink-0 ${active ? 'opacity-80' : 'text-fg-muted'}`}>{count}</span>;
}

// Icon + label + count for the pill switcher; count styling mirrors ProjectView's.
export function SegmentedTabLabel({ icon, text, count, active }: { icon: React.ReactNode; text: string; count: number | null; active: boolean }) {
  return (
    <>
      <span className="shrink-0 inline-flex" aria-hidden>{icon}</span>
      <span>{text}</span>
      <TabCount count={count} active={active} />
    </>
  );
}

export function PluginIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z" />
    </svg>
  );
}

export function PaletteIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3a9 9 0 1 0 0 18h1.5a2 2 0 0 0 1.4-3.4 2 2 0 0 1 1.4-3.4H19a2.5 2.5 0 0 0 2.5-2.5A9 9 0 0 0 12 3z" />
      <circle cx="7.5" cy="12" r="1" />
      <circle cx="10" cy="7.5" r="1" />
      <circle cx="15" cy="7.5" r="1" />
      <circle cx="17.5" cy="11.5" r="1" />
    </svg>
  );
}
