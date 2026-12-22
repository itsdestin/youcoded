// Which chat a desktop window reopens on after a reload; otherwise it opened the oldest chat
// and the next message could go to the wrong conversation. sessionStorage on purpose: it is
// per window and survives that window's reload (localStorage is shared by all windows).

import { useEffect, useRef, useState } from 'react';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const KEY = 'youcoded-desktop-place';

/** Storage that throws reads as no place. */
export function readDesktopPlace(store: StorageLike): string | null {
  try { return store.getItem(KEY) || null; } catch { return null; }
}

/** null forgets the place, so no stale id lingers. */
export function writeDesktopPlace(store: StorageLike, sessionId: string | null): void {
  try {
    if (sessionId) store.setItem(KEY, sessionId); else store.removeItem(KEY);
  } catch { /* nothing to remember it in */ }
}

/** `ownedSessionIds` is main's list for THIS window, so a closed or moved chat is not in it.
 *  Falls back to the first chat if auto-selecting is allowed. */
export function chooseDesktopPlace(input: {
  stored: string | null;
  ownedSessionIds: string[];
  mayAutoSelect: boolean;
}): string | null {
  const { stored, ownedSessionIds, mayAutoSelect } = input;
  if (!mayAutoSelect) return null;
  if (stored && ownedSessionIds.includes(stored)) return stored;
  return ownedSessionIds[0] ?? null;
}

export function chooseDesktopPlaceFromList(list: { id: string }[], mayAutoSelect: boolean): string | null {
  return chooseDesktopPlace({
    stored: readDesktopPlace(window.sessionStorage),
    ownedSessionIds: list.map((s) => s.id),
    mayAutoSelect,
  });
}

/** An empty screen is only worth saving once this window has shown a chat: before that,
 *  writing it would erase the place about to be restored. */
export function shouldSavePlace(sessionId: string | null, hasShownChat: boolean): boolean {
  return sessionId !== null || hasShownChat;
}

/** "Has the first chat list arrived?" plus the save effect, which waits for it. Desktop only
 *  (phones: remote-place.ts). */
export function useSessionListLoaded(sessionId: string | null, remote: boolean): [boolean, (v: boolean) => void] {
  const [loaded, setLoaded] = useState(false);
  const hasShownChat = useRef(false);
  useEffect(() => {
    if (!loaded || remote || !shouldSavePlace(sessionId, hasShownChat.current)) return;
    if (sessionId) hasShownChat.current = true;
    writeDesktopPlace(window.sessionStorage, sessionId);
  }, [sessionId, loaded, remote]);
  return [loaded, setLoaded];
}
