// Lets spreadsheet viewers take part in Ctrl+F. ContentFindBar searches page text, but a sheet
// draws only its visible cells: a sheet registers an adapter that counts matches in its DATA
// and scrolls to match N. Other viewers register nothing.

export interface SheetFindAdapter {
  /** How many cells contain `query` (case-insensitive), in reading order. Same query, same answer, always. */
  search(query: string): number;
  /** Scroll to match number `index` (0-based, < the count last returned) and resolve with its drawn <td>. */
  reveal(index: number): Promise<HTMLElement | null>;
}

let adapter: SheetFindAdapter | null = null;
const rewalkListeners = new Set<() => void>();
const adapterListeners = new Set<() => void>();

export function registerSheetFind(a: SheetFindAdapter): () => void {
  adapter = a;
  adapterListeners.forEach((l) => l());
  return () => { if (adapter === a) { adapter = null; adapterListeners.forEach((l) => l()); } };
}
export const getSheetFind = (): SheetFindAdapter | null => adapter;
/** The bar re-reads the adapter when a viewer registers or leaves (another tab, another file). */
export function onSheetFindChange(l: () => void): () => void {
  adapterListeners.add(l);
  return () => { adapterListeners.delete(l); };
}

/** The sheet changed under an open search (a tab switch): the bar should count and highlight again. */
export function requestFindRewalk(): void {
  rewalkListeners.forEach((l) => l());
}
export function onFindRewalk(l: () => void): () => void {
  rewalkListeners.add(l);
  return () => { rewalkListeners.delete(l); };
}

// The sheet says "drawn cells changed" after scrolling; the bar re-marks its matches.
const drawnListeners = new Set<() => void>();
export function notifySheetDrawn(): void { drawnListeners.forEach((l) => l()); }
export function onSheetDrawn(l: () => void): () => void { drawnListeners.add(l); return () => { drawnListeners.delete(l); }; }

// The sheet's green selection, for the right-click Copy (it may not be in the page).
let selectionText: (() => string) | null = null;
export function registerSheetSelection(f: () => string): () => void {
  selectionText = f;
  return () => { if (selectionText === f) selectionText = null; };
}
export const getSheetSelectionText = (): string | null => (selectionText ? selectionText() : null);
