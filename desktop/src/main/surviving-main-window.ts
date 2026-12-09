// WHY: main.ts's `mainWindow` is the FIRST window and is never re-pointed. Once the user closes it while another window
// stays open, anything that targets "the main window" (buddy's open-in-main, hook events for sessions nobody owns) hit a
// destroyed window and silently did nothing. This picks a live one instead: the first window if it is still alive,
// else the oldest surviving main window (the registry's leader), else null.
interface WindowLike { isDestroyed(): boolean }
interface RegistryLike { getMainWindowIds(): number[] }

export function survivingMainWindow<W extends WindowLike>(
  first: W | null | undefined,
  registry: RegistryLike,
  windowFromWcId: (wid: number) => W | null,
): W | null {
  if (first && !first.isDestroyed()) return first;
  for (const wid of registry.getMainWindowIds()) {
    const w = windowFromWcId(wid);
    if (w && !w.isDestroyed()) return w;
  }
  return null;
}
