// The roster as `decide` needs it, taken from the real RosterVerifier (crypto/roster.ts).
//
// WHY so little: crypto/roster.ts settles WHICH removals stand (the same on every device). decide.ts only asks who is known and who is removed. A removal
// entry still carries a `cutoff` field, and `witness` entries may exist; nothing reads them (see decide.ts, "a removed device's past").
import type { RosterVerifier } from '../crypto/roster';
import type { DecideRoster } from './decide';

export function rosterView(verifier: RosterVerifier): DecideRoster {
  return {
    devices: () => [...verifier.devices.keys()],
    isKnown: (d) => verifier.devices.has(d),
    isRemoved: (d) => verifier.removed.has(d),
  };
}
