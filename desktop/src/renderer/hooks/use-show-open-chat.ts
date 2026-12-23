import { useCallback } from 'react';

interface Directory { windows: Array<{ window: { id: number }; sessions?: Array<{ id: string }> }> }

/** Show a chat that is already open. One held by another app window is brought forward there, and the answer
 *  is true: this window has nothing to move to. Also true for one no window holds any more (closed in another
 *  window): selecting it would draw an empty chat. */
export function useShowOpenChat(registry: { has: (id: string) => boolean }, directory: Directory | null, select: (id: string) => void) {
  return useCallback((id: string): boolean => {
    if (registry.has(id)) { select(id); return false; }
    const other = directory?.windows.find((w) => w.sessions?.some((x) => x.id === id));
    if (other) window.claude.detach?.focusAndSwitch?.({ windowId: other.window.id, sessionId: id });
    return true;
  }, [registry, directory, select]);
}
