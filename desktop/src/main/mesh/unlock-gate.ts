// The policy around presence.ts: when does adding, removing or combining devices get to go ahead?
//
// RULES (design 2.4 / 8, owner-approved B-6):
//  * Only a `confirmed` answer from the operating system mints a permission slip. The slip is held HERE, in main-process memory, and nothing
//    outside this class can create one: the screen's unlock call only ASKS (it triggers the OS prompt); it never carries a "yes".
//  * `no-device-lock` (the system says this device has no lock) is the ONE case where the app's own "Confirm it is you" screen counts. Even then
//    this module re-asks the system before it believes the screen: a caller that claims "the person pressed Confirm" on a device that HAS a lock is
//    simply asked for the real unlock again.
//  * `unavailable` is a loud, named refusal. WHY not a quiet fall back to the app's own screen: that screen proves nothing, so a device that may
//    well be locked would lose its gate without anyone being told. (The owner may choose otherwise: it is listed as an open decision.)
//  * `refused` changes nothing and says so.
//  * A slip is single-use, tied to ONE action and its target (add THIS asking device / remove THESE devices / combine with THIS set), and expires
//    after UNLOCK_MS. A slip for something else is burned, not kept: a mismatch must never leave a usable slip behind.
import type { Presence } from './presence';

/** How long a confirmed unlock stays good. 60 s: long enough to finish the one action it was for (the screen follows the unlock at once), short enough that a walked-away-from screen cannot be used later. The OS prompt's own waiting time is not counted: the clock starts when it is passed. */
export const UNLOCK_MS = 60_000;

type UnlockRefusal =
  | 'unlock-refused'      // the person cancelled or failed the system prompt
  | 'unlock-unavailable'  // a lock may exist but this app cannot ask it
  | 'unlock-busy'         // a system prompt is already open
  | 'confirm-in-app';     // not a failure: no lock on this device, so the app's own "Confirm it is you" screen is next
export type UnlockOutcome = { ok: true } | { ok: false; reason: UnlockRefusal };

export class UnlockGate {
  readonly #presence: Presence;
  readonly #now: () => number;
  #slip: { key: string; at: number } | null = null;
  #asking = false;

  constructor(presence: Presence, now: () => number = Date.now) {
    this.#presence = presence;
    this.#now = now;
  }

  /** Ask the system to prove the person is here, for ONE action named by `key`. `inApp` = the person pressed the app's own Confirm (counts only on a device with no lock). */
  async request(key: string, reason: string, inApp: boolean): Promise<UnlockOutcome> {
    if (this.#asking) return { ok: false, reason: 'unlock-busy' };
    this.#slip = null; // a new ask replaces whatever was there
    this.#asking = true;
    let answer: Awaited<ReturnType<Presence['confirm']>>;
    try { answer = await this.#presence.confirm(reason); } catch { answer = 'unavailable'; } finally { this.#asking = false; } // a presence that throws is "could not ask", never a yes
    switch (answer) {
      case 'confirmed': break;
      case 'no-device-lock': if (!inApp) return { ok: false, reason: 'confirm-in-app' }; break;
      case 'refused': return { ok: false, reason: 'unlock-refused' };
      default: return { ok: false, reason: 'unlock-unavailable' };
    }
    this.#slip = { key, at: this.#now() };
    return { ok: true };
  }

  /** Spend the slip for this exact action. Always burns it, matching or not. */
  take(key: string): boolean {
    const s = this.#slip;
    this.#slip = null;
    return !!s && s.key === key && this.#now() - s.at < UNLOCK_MS;
  }

  /** Throw away any slip held (an attempt that could not even be matched to a target). */
  burn(): void { this.#slip = null; }

  /** A usable slip exists (the screens' `fresh`). */
  fresh(): boolean {
    return !!this.#slip && this.#now() - this.#slip.at < UNLOCK_MS;
  }
}
