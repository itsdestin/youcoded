// The session pill's context menu (and the rename dialog it opens).
import React, { useState, useCallback, useMemo } from 'react';
import { getCapabilities } from '../../platform';
import { isWatchedChat } from '../../state/watch-state';
import { namingApi } from '../assistant-settings/naming-api';
import type { MenuEntry } from '../context-menu/build-menu';
import type { SessionEntry, WindowDirectory } from './session-marks';

/** Right-click (or long-press) a pill: rename, move the session to another window, or close it. The one tear-off route
 *  that works on every platform, by keyboard and by finger. */
export function usePillMenu({ sessions, windowDirectory, myWindowId, viewer, onClose }: {
  sessions: SessionEntry[];
  windowDirectory?: WindowDirectory | null;
  myWindowId?: number | null;
  viewer?: boolean;
  /** The strip's usual close, which asks first. */
  onClose: (id: string, name?: string) => void;
}) {
  // ── The pill's menu: the route that works everywhere ──────────────────────
  // Right-click or long-press → "Move to new window" / "Move to window N". By keyboard and finger, and the ONLY
  // way a finger moves a session between windows on Linux/Wayland (touch never becomes a browser drag there).
  const [renameId, setRenameId] = useState<string | null>(null);
  const [pillMenu, setPillMenu] = useState<{ x: number; y: number; sessionId: string } | null>(null);
  const handlePillContextMenu = useCallback((e: React.MouseEvent, sessionId: string) => {
    const det = (window as any).claude?.detach;
    // Desktop Electron only: the phone and remote browser are one window whose shim stubs every detach call.
    // (`viewer` owns no sessions.)
    if (viewer || !getCapabilities().nativeWindows || typeof det?.openDetached !== 'function') return; // viewer: see its prop. R4-1: capability, was a three-way guess; the function check is a feature-detect
    e.preventDefault();
    e.stopPropagation();
    setPillMenu({ x: e.clientX, y: e.clientY, sessionId });
  }, [viewer]);
  const pillMenuEntries = useMemo((): MenuEntry[] => {
    if (!pillMenu) return [];
    const det = (window as any).claude?.detach;
    const { sessionId } = pillMenu;
    const ended = !!sessions.find((s) => s.id === sessionId)?.ended;
    // A tab showing another computer's chat has nothing to hand to a second window.
    const stays = ended || isWatchedChat(sessionId);
    const entries: MenuEntry[] = [{
      type: 'item', id: 'move-new-window', label: 'Move to new window', icon: 'open',
      // Chrome's rule: a window's only session cannot be torn off — that
      // would close this window and open an identical one.
      disabled: sessions.length <= 1 || stays,
      run: () => det?.openDetached?.({ sessionId }),
    }];
    const others = (windowDirectory?.windows ?? []).filter((w) => w?.window && w.window.id !== myWindowId);
    if (others.length) entries.push({ type: 'sep' });
    for (const w of others) {
      const names = (w.sessions ?? []).map((x) => x.name).filter(Boolean);
      const hint = names.length ? ` — ${names.slice(0, 2).join(', ')}${names.length > 2 ? '…' : ''}` : '';
      entries.push({
        type: 'item', id: `move-${w.window.id}`, label: `Move to ${w.window.label}${hint}`, icon: 'open',
        disabled: stays,
        // The same message a cross-window drop sends: main moves ownership
        // from THIS window (the sender) to the named one.
        run: () => det?.dragDropped?.({ sessionId, targetWindowId: w.window.id, insertIndex: 0 }),
      });
    }
    const name = sessions.find((s) => s.id === sessionId)?.name ?? 'Untitled session';
    entries.push({ type: 'sep' }, { type: 'item', id: 'close-session', label: 'Close session', icon: 'close', run: () => onClose(sessionId, name) });
    if (namingApi()) entries.unshift({ type: 'item', id: 'rename-session', label: 'Rename session…', icon: 'rename', run: () => setRenameId(sessionId) });
    return entries;
  }, [pillMenu, sessions, windowDirectory, myWindowId, onClose]);

  return { handlePillContextMenu, pillMenuEntries, renameId, setRenameId, pillMenu, setPillMenu };
}
