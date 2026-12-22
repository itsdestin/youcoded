// A strip of open documents, each closable (SegmentedTabs has no close). A tab can be ASLEEP
// (editor closed to save memory): dimmer with a moon, never removed on its own.
import React from 'react';
import { Tooltip } from './Tooltip';

export interface DocumentTab {
  id: string;
  label: string;
  icon?: React.ReactNode;
  asleep?: boolean;
  /** e.g. Office's Home. */
  closable?: boolean;
  /** The ✕ stays visible, disabled, with this tooltip. */
  closeNote?: string;
}

export interface DocumentTabsProps {
  tabs: readonly DocumentTab[];
  activeId: string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  label: string;
  className?: string;
  /** Shrink to share the strip instead of scrolling. */
  shrink?: boolean;
  /** Outlined buttons, where the inset fill matches the panel behind (the Browser). */
  boxed?: boolean;
}

export function DocumentTabs({ tabs, activeId, onSelect, onClose, label, className = '', shrink = false, boxed = false }: DocumentTabsProps) {
  return (
    <div role="tablist" aria-label={label} className={`scroll-mask-x scroll-mask--chips flex items-center gap-1 min-w-0 overflow-x-auto select-none ${className}`}>
      {tabs.map((t) => {
        const current = t.id === activeId;
        const closable = t.closable !== false;
        const tab = (
          <div
            key={t.id}
            className={`group ${shrink ? 'shrink basis-56 min-w-20' : 'shrink-0'} flex items-center h-8 max-w-56 rounded-md transition-colors ${
              boxed
                ? `border ${current ? 'bg-well border-fg-muted text-fg font-medium shadow-sm' : 'border-edge-dim text-fg-2 hover:bg-panel hover:border-edge hover:text-fg active:bg-edge'}`
                : current ? 'bg-inset text-fg' : 'text-fg-2 hover:bg-inset hover:text-fg active:bg-edge'
            }`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={current}
              data-document-tab={t.id}
              onClick={() => onSelect(t.id)}
              className={`flex items-center gap-2 min-w-0 ${shrink ? 'flex-1' : ''} h-full text-sm ${closable ? 'pl-2.5 pr-1' : 'px-2.5'} rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
            >
              {t.icon && <span className={`shrink-0 ${t.asleep ? 'text-fg-muted' : ''}`}>{t.icon}</span>}
              <span className={`truncate ${t.asleep ? 'text-fg-muted' : ''}`}>{t.label}</span>
              {t.asleep && <MoonGlyph />}
            </button>
            {closable && withNote(t.closeNote,
              <button
                type="button"
                aria-label={t.closeNote ? `Close ${t.label}: ${t.closeNote}` : `Close ${t.label}`}
                aria-disabled={t.closeNote ? true : undefined}
                onClick={() => { if (!t.closeNote) onClose(t.id); }}
                className={`coarse-hit mr-1 w-5 h-5 shrink-0 flex items-center justify-center rounded text-fg-muted hover:text-fg hover:bg-edge focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  current ? '' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 touch-reveal'
                }`}
              >
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeWidth={2.5} d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>,
            )}
          </div>
        );
        return t.asleep
          ? <Tooltip key={t.id} text="Asleep to save memory. Opens where you left off." placement="bottom">{tab}</Tooltip>
          : tab;
      })}
    </div>
  );
}

/** aria-disabled still takes hover. */
function withNote(note: string | undefined, button: React.ReactElement<Record<string, unknown>>): React.ReactNode {
  return note ? <Tooltip text={note} placement="bottom">{button}</Tooltip> : button;
}

function MoonGlyph() {
  return (
    <svg className="w-3.5 h-3.5 shrink-0 text-fg-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-label="Asleep">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 14.5A8 8 0 019.5 4a8 8 0 1010.5 10.5z" />
    </svg>
  );
}
