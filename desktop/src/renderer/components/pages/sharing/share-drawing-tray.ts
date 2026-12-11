// A slot above the page chat's message box that a DRAWING can fill, and only in the photo-only build (`shoot`).
// WHY this file: the notes-for-the-assistant strip (pages sharing, round 3 drawings) has to be photographed in the real chat, above the
// real message box, and that spot belongs to PageHost. The real app and the website never carry it: outside the photo-only build the
// hook returns null before it reads anything (same build-time constant as shoot-mode.tsx), so no screen changes.
import { useSyncExternalStore } from 'react';
import type React from 'react';

declare const __SHOOT__: boolean;

let current: React.ReactNode = null;
const listeners = new Set<() => void>();

/** The drawing host puts a strip here (or null to take it away). Only the photo-only build ever calls it. */
export function setDrawnTray(node: React.ReactNode): void {
  current = node;
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function useDrawnTray(): React.ReactNode {
  if (!(typeof __SHOOT__ !== 'undefined' && __SHOOT__)) return null;
  // eslint-disable-next-line react-hooks/rules-of-hooks -- guarded by a build-time constant, never changes within one build
  return useSyncExternalStore(subscribe, () => current, () => null);
}
