// Whether the KDE script that moves the buddy on Wayland is live, cached: the drag path asks on every frame and the
// real answer costs two subprocess calls.
import { helperStatus, type HelperStatus } from './kwin-helper';

let cache: HelperStatus | null = null;
let onHelperLost: (() => void) | null = null;

/** The last answer, or null before the first. Synchronous: the buddy's drag loop reads it. */
export function cachedBuddyHelperStatus(): HelperStatus | null {
  return cache;
}

/** For a helper that stops being live under a shown buddy (it can be switched off in KDE's settings). Left up,
 *  he cannot be dragged and his chat and bar open in the screen corner. */
export function setBuddyHelperLostHandler(fn: (() => void) | null): void {
  onHelperLost = fn;
}

export async function refreshBuddyHelperStatus(): Promise<HelperStatus> {
  const previous = cache;
  const wasLive = cache?.needed === true && cache.installed === true;
  try {
    cache = await helperStatus();
    // No answer is not "gone" (a busy desktop just after login): a working buddy stays as he was, and
    // the next check decides.
    if (cache.unanswered && wasLive) cache = previous!;
  } catch (err) {
    // `needed` cannot change while the app runs, so a previous answer keeps that half and only drops "installed".
    // With no previous answer, say not needed: refusing would take a working buddy from people who never needed one.
    const reason = err instanceof Error ? err.message : String(err);
    cache = cache ? { ...cache, installed: false, reason } : { needed: false, supported: false, installed: false, reason };
  }
  if (wasLive && !(cache.needed === true && cache.installed === true)) onHelperLost?.();
  return cache;
}

/** Why the buddy may not be shown, or null. Consent is enforced in the main process because the settings screen is
 *  not the only thing that turns him on. Refuses on `needed`, never on "is this Linux": X11 users need no helper. */
export function buddyShowRefusal(status: HelperStatus | null): string | null {
  if (!status || !status.needed || status.installed) return null;
  // Never guess a cause (docs/error-message-standards.md).
  return status.reason ?? 'The buddy needs its KDE helper on this desktop, and the helper is not running.';
}
