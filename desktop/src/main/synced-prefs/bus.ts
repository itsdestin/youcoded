// What a settings store tells sync, and the rows the app hands to it. No imports on purpose: any store may use this.

/** One row of the synced-settings table: a setting read and written as named items (a single value is one item, `_`). */
export interface PrefRow {
  name: string;
  /** Travels only while "Sync theme across devices?" is on. */
  gate?: 'theme';
  /** What the person has here, item by item; null = it cannot be read right now (the row is left alone). An untouched default reads as `{}`. */
  read(): Promise<Record<string, unknown> | null>;
  /** What the app itself puts there before anyone touches it: exactly this, never synced, counts as `{}`. */
  defaults?: Record<string, unknown>;
  /** An item taken away here stays on the other devices: the app itself clears it on a device that cannot use it. */
  noRemoval?: true;
  /** Write what arrived from another device; `undefined` removes the item. Anything the value may not be is dropped, never stored. */
  apply(changes: Record<string, unknown>): Promise<void>;
}

const rows = new Map<string, PrefRow>();
const listeners = new Set<() => void>();

export function registerPrefRows(...add: PrefRow[]): void {
  for (const r of add) rows.set(r.name, r);
  notePrefsChanged();
}
export const prefRows = (): PrefRow[] => [...rows.values()];
/** A store saved something that may be a synced setting. Cheap, and safe to call for a save that changed nothing. */
export function notePrefsChanged(): void { for (const l of listeners) l(); }
export function onPrefsChanged(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }
/** Test only. */
export function resetPrefRowsForTests(): void { rows.clear(); listeners.clear(); }
