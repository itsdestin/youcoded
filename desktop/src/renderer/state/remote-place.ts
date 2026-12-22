// Where a phone opens. Pure functions because App cannot be mounted in a test and these rules
// are easy to get wrong (a phone jumping away from what you were reading). Pinned by
// tests/remote-place.test.ts.

import { isAndroidAppPage } from '../android-page';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;
export interface PlaceStorages { session: StorageLike; local: StorageLike }

const PLACE_KEY_PREFIX = 'youcoded-remote-place:';

/** The host a stored place belongs to: the paired target's host:port, else the page's own. */
export function remotePlaceHostId(target: string | null, locationHost: string): string {
  if (target) {
    try { return new URL(target).host || locationHost; } catch { /* fall through */ }
  }
  return locationHost;
}

/** Per tab, mirrored per host into localStorage; storage that throws reads as no place. */
export function readRemotePlace(storages: PlaceStorages, hostId: string): string | null {
  const key = PLACE_KEY_PREFIX + hostId;
  for (const store of [storages.session, storages.local]) {
    try {
      const v = store.getItem(key);
      if (v) return v;
    } catch { /* try the next one */ }
  }
  return null;
}

export function writeRemotePlace(storages: PlaceStorages, hostId: string, sessionId: string): void {
  const key = PLACE_KEY_PREFIX + hostId;
  for (const store of [storages.session, storages.local]) {
    try { store.setItem(key, sessionId); } catch { /* nothing to remember it in */ }
  }
}

/** The browser's storages, kept out of the pure functions. */
export function remotePlaceStorages(): PlaceStorages {
  return { session: window.sessionStorage, local: window.localStorage };
}

export function remotePlaceHost(): string {
  let target: string | null = null;
  try { target = window.localStorage.getItem('youcoded-remote-target'); } catch { /* none */ }
  // '' on the Android app's page: existing saved keys have no host, and changing that would lose
  // every phone's last conversation.
  return remotePlaceHostId(target, isAndroidAppPage() ? '' : window.location.host);
}

/** The stored place if it still exists, else the desktop's, else the first. */
export function choosePlaceOnHydrate(input: {
  stored: string | null;
  existingSessionIds: string[];
  focusSessionId: string | null | undefined;
}): string | null {
  const { stored, existingSessionIds, focusSessionId } = input;
  if (stored && existingSessionIds.includes(stored)) return stored;
  if (focusSessionId && existingSessionIds.includes(focusSessionId)) return focusSessionId;
  return existingSessionIds[0] ?? null;
}

/** After a conversation goes away: unchanged unless it was on screen; then the desktop's focus
 *  (unless that is the destroyed one), then the first remaining. */
export function chooseAfterDestroyed(input: {
  destroyedId: string;
  currentId: string | null;
  remainingIds: string[];
  focusSessionId: string | null | undefined;
}): string | null {
  const { destroyedId, currentId, remainingIds, focusSessionId } = input;
  if (currentId !== destroyedId) return currentId;
  if (focusSessionId && focusSessionId !== destroyedId && remainingIds.includes(focusSessionId)) return focusSessionId;
  return remainingIds[0] ?? null;
}
