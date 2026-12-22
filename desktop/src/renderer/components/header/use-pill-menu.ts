// The session pill's context menu (and the rename dialog it opens).
import React, { useState, useCallback, useMemo } from 'react';
import { getCapabilities } from '../../platform';
import { namingApi } from '../assistant-settings/naming-api';
import type { MenuEntry } from '../context-menu/build-menu';
import type { SessionEntry, WindowDirectory } from './session-marks';

/** Right-click (or long-press) a pill: rename, or move the session to another window. The one tear-off route
 *  that works on every platform, by keyboard and by finger. */
export function usePillMenu({ sessions, windowDirectory, myWindowId, viewer }: {
  sessions: SessionEntry[];
  windowDirectory?: WindowDirectory | null;
  myWindowId?: number | null;
  viewer?: boolean;
}) {
  // ── The pill's menu: the route that works everywhere ──────────────────────
  //
  // Right-click (or long-press) a pill → "Move to new window" / "Move to
  // window N". Cannot fail on any platform, works by keyboard, and it is the
  // ONLY way a finger moves a session between windows on Linux/Wayland (touch
  // never becomes a browser drag there — measured 2026-09-04).
  const [renameId, setRenameId] = useState<string | null>(null);
  const [pillMenu, setPillMenu] = useState<{ x: number; y: number; sessionId: string } | null>(null);
  const handlePillContextMenu = useCallback((e: React.MouseEvent, sessionId: string) => {
    const det = (window as any).claude?.detach;
    // Desktop Electron only. The phone and the remote browser are one window,
    // and their shim stubs every detach call as a no-op — so the function
    // check alone would offer "Move to new window" there and do nothing.
    if (viewer || !getCapabilities().nativeWindows || typeof det?.openDetached !== 'function') return; // viewer: see its prop. R4-1: capability, was a three-way guess; the function check is a feature-detect
    e.preventDefault();
    e.stopPropagation();
    setPillMenu({ x: e.clientX, y: e.clientY, sessionId });
  }, [viewer]);
  const pillMenuEntries = useMemo((): MenuEntry[] => {
    if (!pillMenu) return [];
    const det = (window as any).claude?.detach;
    const { sessionId } = pillMenu;
    const entries: MenuEntry[] = [{
      type: 'item', id: 'move-new-window', label: 'Move to new window', icon: 'open',
      // Chrome's rule: a window's only session cannot be torn off — that
      // would close this window and open an identical one.
      disabled: sessions.length <= 1,
      run: () => det?.openDetached?.({ sessionId }),
    }];
    const others = (windowDirectory?.windows ?? []).filter((w) => w?.window && w.window.id !== myWindowId);
    if (others.length) entries.push({ type: 'sep' });
    for (const w of others) {
      const names = (w.sessions ?? []).map((x) => x.name).filter(Boolean);
      const hint = names.length ? ` — ${names.slice(0, 2).join(', ')}${names.length > 2 ? '…' : ''}` : '';
      entries.push({
        type: 'item', id: `move-${w.window.id}`, label: `Move to ${w.window.label}${hint}`, icon: 'open',
        // The same message a cross-window drop sends: main moves ownership
        // from THIS window (the sender) to the named one.
        run: () => det?.dragDropped?.({ sessionId, targetWindowId: w.window.id, insertIndex: 0 }),
      });
    }
    if (namingApi()) entries.unshift({ type: 'item', id: 'rename-session', label: 'Rename session…', icon: 'rename', run: () => setRenameId(sessionId) });
    return entries;
  }, [pillMenu, sessions.length, windowDirectory, myWindowId]);

  return { handlePillContextMenu, pillMenuEntries, renameId, setRenameId, pillMenu, setPillMenu };
}
