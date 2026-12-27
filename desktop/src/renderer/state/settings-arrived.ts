// THE one notice that settings arrived from another device. A screen that holds a synced setting re-reads it here, so it shows at once.
// WHY a re-read and not the value: what is being typed or dragged stays in the screen's own draft; only the saved list or choice is replaced.
import { useEffect, useRef } from 'react';
import { SYNCED_ROWS, type SyncedRow } from '../../shared/synced-rows';

type Listener = (rows: ReadonlySet<SyncedRow>) => void;

export function onSettingsArrived(rows: readonly SyncedRow[], fn: Listener): () => void {
  const off = (window as any).claude?.mesh?.onSettingsArrived?.((arrived: unknown) => {
    // a screen that is not a window of the computer is told only that something arrived: everything may have
    const names = Array.isArray(arrived) ? arrived as SyncedRow[] : SYNCED_ROWS;
    const mine = new Set(names.filter((r) => rows.includes(r)));
    if (mine.size > 0) fn(mine);
  });
  return typeof off === 'function' ? off : () => undefined;
}

export function useSettingsArrived(rows: readonly SyncedRow[], fn: Listener): void {
  const latest = useRef(fn);
  latest.current = fn;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the row list is a constant at every caller
  useEffect(() => onSettingsArrived(rows, (r) => latest.current(r)), []);
}
