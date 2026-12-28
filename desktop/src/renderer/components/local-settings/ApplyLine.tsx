// The floating Apply line of the two local-engine settings windows.
import React from 'react';
import { Button } from '../ui';
import { OverlayPanel } from '../overlays/Overlay';

/**
 * The Apply line, for a `Dialog`'s `footer`. Floats over the foot of the list so no row moves when it appears.
 * Null while nothing is waiting.
 */
export function applyLine({ count, effect, busy, blocked = null, onApply, onDiscard }: {
  count: number; effect: string; busy: boolean; onApply: () => void; onDiscard: () => void;
  /** Why Apply is off, shown in place of `effect`. */
  blocked?: string | null;
}): React.ReactNode {
  if (count === 0) return null;
  return (
    // Zero height, and the footer's own padding cancelled: the list keeps its full size underneath.
    <div className="relative h-0 -mb-3 sm:-mb-4">
      <OverlayPanel layer={3} role="status" data-testid="settings-apply-line"
        className="absolute bottom-3 left-0 right-0 flex items-center gap-x-3 px-4 py-2.5 text-xs shadow-lg bg-accent text-on-accent"
        style={{ borderRadius: 'var(--radius-lg)' }}>
        <span className="min-w-0 flex flex-wrap gap-x-1.5">
          <span className="whitespace-nowrap font-medium">{busy ? 'Checking with the engine…' : `${count} ${count === 1 ? 'change' : 'changes'} waiting.`}</span>
          {!busy && <span className="whitespace-nowrap opacity-80">{blocked ?? effect}</span>}
        </span>
        <span className="flex items-center gap-1.5 ml-auto shrink-0">
          <Button variant="on-accent-outline" size="sm" disabled={busy} onClick={onDiscard}>Discard</Button>
          <Button variant="on-accent-solid" size="sm" disabled={busy || blocked !== null} onClick={onApply}>Apply</Button>
        </span>
      </OverlayPanel>
    </div>
  );
}
