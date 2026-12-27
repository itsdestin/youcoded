// When a device asks the relay to hold (store) frames for this set, once the set has a super-host (design 2.5: "the relay stores nothing for that user, except while the
// super-host cannot be reached; the user can switch that fallback off"). PURE: it reads facts and answers what to do; the service applies it.
//
// THE RULES (deterministic; the same inputs always give the same answer):
//  1. The user's own switch wins, always. Fallback OFF means the relay never holds: answer 'off' at once, whatever else is true.
//  2. Without a keeper in the set there is nothing to decide: answer nothing (the relay stays as it is, on from the first pairing).
//  3. A keeper has been reachable for at least `offGraceMs` and the relay is holding: turn holding OFF (the keeper is catching everyone up; it can still read what was already held,
//     because the switch only stops NEW holds).
//  4. No keeper has been reachable for at least `onGraceMs` and the relay is not holding: turn holding ON (the fallback).
// FLAPPING: a state (reachable / not) must hold steady for its grace time before anything flips, so a keeper that blinks for a few seconds changes nothing; the clock restarts
// at every change. Several devices run this at once with the same presence from the relay and the same answer, and setting a switch to the value it already has is harmless,
// so two devices flipping the same way at the same moment is fine; opposite flips cannot happen for longer than one grace period. The keeper itself never runs this.
export interface HoldingInput { now: number; haveKeepers: boolean; keeperReachable: boolean; userOff: boolean; /** the relay's last answer, null = not known */ holding: boolean | null }
export interface HoldingAnswer { action: 'on' | 'off' | null; /** look again in this many ms (a grace period is running), or null */ wakeInMs: number | null }

export class HoldingPolicy {
  #state: { reachable: boolean; since: number } | null = null;
  constructor(private readonly o: { onGraceMs: number; offGraceMs: number }) {}
  review(i: HoldingInput): HoldingAnswer {
    if (i.userOff) return { action: i.holding === false ? null : 'off', wakeInMs: null };
    if (!i.haveKeepers) { this.#state = null; return { action: null, wakeInMs: null }; }
    if (!this.#state || this.#state.reachable !== i.keeperReachable) this.#state = { reachable: i.keeperReachable, since: i.now };
    const held = i.now - this.#state.since;
    const grace = i.keeperReachable ? this.o.offGraceMs : this.o.onGraceMs;
    const want = i.keeperReachable ? 'off' : 'on';
    const already = i.holding === (want === 'on');
    if (already) return { action: null, wakeInMs: null };
    return held >= grace ? { action: want, wakeInMs: null } : { action: null, wakeInMs: grace - held };
  }
}
