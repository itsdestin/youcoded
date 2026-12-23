// Asks a spreadsheet viewer to show a sheet tab: a cell comment on a hidden tab has no cell
// to highlight until XlsxView switches (used by CommentsMargin and use-ref-source-highlight).
const EVENT = 'youcoded:sheet-reveal';

export function revealSheet(path: string, sheet: string): void {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { path, sheet } }));
}

/** XlsxView subscribes for its own file; returns the unsubscribe. */
export function onSheetReveal(path: string, show: (sheet: string) => void): () => void {
  const listener = (e: Event) => {
    const d = (e as CustomEvent<{ path: string; sheet: string }>).detail;
    if (d?.path === path) show(d.sheet);
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
