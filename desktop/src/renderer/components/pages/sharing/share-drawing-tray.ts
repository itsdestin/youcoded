// Slots in real screens that a DRAWING can fill, and only in the photo-only build (`shoot`).
// WHY this file: the pages-sharing design drawings (rounds 3 and 4) have to be photographed inside the real screens: the notes strip
// above the page chat's message box, the marketplace's grid, a plugin's detail page, the Pages list and Page settings. Each of those
// belongs to a real component, which asks for its slot here. The real app and the website never carry a drawing: outside the
// photo-only build the hook returns null before it reads anything (same build-time constant as shoot-mode.tsx), so no screen changes.
import { useSyncExternalStore } from 'react';
import type React from 'react';

declare const __SHOOT__: boolean;

const slots = new Map<string, React.ReactNode>();
const listeners = new Set<() => void>();

/** The drawing host puts something in a slot (or null to take it away). Only the photo-only build ever calls it. */
export function setDrawnSlot(key: string, node: React.ReactNode): void {
  if (node == null) slots.delete(key); else slots.set(key, node);
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** What a drawing put in this slot (null when nothing, and always null outside the photo-only build). */
export function useDrawnSlot(key: string): React.ReactNode {
  if (!(typeof __SHOOT__ !== 'undefined' && __SHOOT__)) return null;
  // eslint-disable-next-line react-hooks/rules-of-hooks -- guarded by a build-time constant, never changes within one build
  return useSyncExternalStore(subscribe, () => slots.get(key) ?? null, () => null);
}

/** The strip above the chat's message box (the first slot; kept under its old names). */
export const setDrawnTray = (node: React.ReactNode): void => setDrawnSlot('tray', node);
export const useDrawnTray = (): React.ReactNode => useDrawnSlot('tray');
