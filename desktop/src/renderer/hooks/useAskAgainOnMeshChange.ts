import { useEffect } from 'react';

/**
 * Calls `ask` each time the Mesh says its chats or devices changed, while `active`.
 *
 * WHY (two-computer test: an empty device never showed a chat that arrived from another device until reload): the empty screen asks
 * "are there past conversations?" once per start, so it kept saying "none". The Mesh pokes every window when its chats or devices change.
 * `active` is true only while the screen is empty and nothing is known to resume, so a device with chats (or with the Mesh off, which has
 * no `mesh` bridge) pays nothing.
 */
export function useAskAgainOnMeshChange(active: boolean, ask: () => void): void {
  useEffect(() => {
    if (!active) return undefined;
    return (window as any).claude?.mesh?.onNoticesChanged?.(ask);
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps -- `ask` is a state setter call; resubscribing on its identity would add nothing
}
