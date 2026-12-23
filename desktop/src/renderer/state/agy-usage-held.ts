// The last Antigravity plan limits this window heard, for screens that open later: main
// pushes status:data only when it changes, so a late subscriber would show none.
import type { AgyUsage } from '../../shared/agy-usage';

let held: AgyUsage | null = null;
/** Bumped on every clear (signed out, account gone), so a reading asked for under the old
 *  account is not stored and shown to the next one. */
let epoch = 0;
const listeners = new Set<() => void>();

export const subscribeAgyUsageHeld = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const getAgyUsageHeld = (): AgyUsage | null => held;

/** The latest numbers: status:data's `agyUsage` (null = none, e.g. signed out), or a fresher reading a screen asked main for. */
export function noteAgyUsage(usage: AgyUsage | null | undefined): void {
  const next = Array.isArray(usage) && usage.length ? usage : null;
  if (!next) epoch += 1;
  if (JSON.stringify(next) === JSON.stringify(held)) return;
  held = next;
  for (const l of [...listeners]) l();
}

/** Which clearing the window is on; take it before asking main for a reading. */
export const agyUsageEpoch = (): number => epoch;

/** A reading a screen asked for: kept only if it has numbers and nothing was cleared since it was asked for (`askedAt` = agyUsageEpoch()). */
export function noteAgyReading(askedAt: number, usage: AgyUsage | null | undefined): void {
  if (askedAt !== epoch || !Array.isArray(usage) || !usage.length) return;
  noteAgyUsage(usage);
}

export function resetAgyUsageHeldForTests(): void { held = null; epoch = 0; listeners.clear(); }
