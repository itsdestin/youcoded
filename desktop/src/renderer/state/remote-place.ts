// Where a phone opens (remote access batch 2, design §3; contract R2).
//
// WHY a module of pure functions: App decides these at several places that cannot be
// exercised in a unit test (App does not mount outside the real bridge), and the rules
// are exactly the part that is easy to get subtly wrong — a phone that jumps away from
// what you were reading. The rules are tested here (tests/remote-place.test.ts).
// (The second rule this file held, when a phone may load history of its own, went with the
// snapshot it waited for: every screen fills from the computer's record, one-core R5-2.)
// App's own use of them was pinned in the since-deleted tests/remote-place-app-wiring.test.ts, an exact-line
// source pin with no behaviour value; deleted 2026-09-16 (Plan B Task 4) with no replacement —
// App still cannot be mounted in a unit test, so that wiring stays covered only by this file's
// pure-function tests plus manual/E2E verification.

import { isAndroidAppPage } from '../android-page';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;
export interface PlaceStorages { session: StorageLike; local: StorageLike }

const PLACE_KEY_PREFIX = 'youcoded-remote-place:';

/**
 * The host a stored place belongs to: the paired target's host:port when the Android
 * app stored one (`youcoded-remote-target`, set by connectToHost), else the page's own
 * host — a phone browser has no stored target.
 */
export function remotePlaceHostId(target: string | null, locationHost: string): string {
  if (target) {
    try { return new URL(target).host || locationHost; } catch { /* fall through */ }
  }
  return locationHost;
}

/** The place is per TAB (sessionStorage), mirrored per host into localStorage as the
 *  fallback for a fresh tab or a reload that lost the tab's storage. Storage that
 *  throws (a private window) reads as no place. */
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

/** The browser's storages; kept out of the pure functions above so they stay testable. */
export function remotePlaceStorages(): PlaceStorages {
  return { session: window.sessionStorage, local: window.localStorage };
}

export function remotePlaceHost(): string {
  let target: string | null = null;
  try { target = window.localStorage.getItem('youcoded-remote-target'); } catch { /* none */ }
  // WHY '' on the Android app's page: its old file:// address had no host, so the saved place keys are "youcoded-remote-place:" with
  // nothing after the colon; the new https address must keep reading them (2026-10-30 A2) or every phone forgets its last conversation.
  return remotePlaceHostId(target, isAndroidAppPage() ? '' : window.location.host);
}

/**
 * Where the phone opens once the computer's session list has arrived: its stored place if
 * that conversation still exists, else the one the desktop is showing, else the first.
 */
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

/** After a conversation goes away: unchanged unless it was the one on screen; then the
 *  desktop's focus, unless the focus IS the destroyed one (session-exit fires before
 *  any desktop window moves), then the first remaining. */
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
