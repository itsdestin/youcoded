// The roster as `decide` needs it, taken from the real RosterVerifier (crypto/roster.ts), plus the shapes of a removal's cut-off and of a witness.
//
// WHY this file exists: crypto/roster.ts settles WHICH removals stand (the same on every device) and carries a removal's `cutoff` as an opaque value
// ("its meaning is the decide layer's"). decide.ts needs to ask "was this device removed, and what did the remover and the witnesses say they held
// for this chat?". This is the one place that turns the verifier's answer into that.
//
// Cut-off shape (a map keyed by chat id): { <chat>: { lastEntry: bytes32 | null, segment: uint, lines: uint, backed: bytes32[] } }
//   lastEntry = the last control entry of the removed device the signer held for that chat; the cut-off is that entry's causal past.
//   backed    = the host entries (claim / takeover) whose head lines the signer holds, so decide can tell a host entry that still has a copy from one
//               whose only copy went with the removed device (rule 3).
// A witness is an ordinary signed roster entry of kind `witness`: { removal: bytes32, held: <same map> }, taken the moment a device first holds the
// removal. The roster treats it as one more entry; this file reads it.
//
// SAFE DIRECTION: a cut-off that does not read is treated as EMPTY, which makes the removed device's entries void (never more trusted than stated).
import type { CborValue } from '../crypto/cbor';
import type { SignedEntry, RosterVerifier } from '../crypto/roster';
import type { CutHeld, DecideRoster, RemovalInfo } from './decide';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const isBytes = (v: unknown, n: number): v is Uint8Array => v instanceof Uint8Array && v.length === n;
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);

export interface HeldInput { lastEntry: string | null; segment?: number; lines?: number; backed?: string[] }
/** Build the `cutoff` argument of makeRemoveEntry, or the `held` of a witness. */
export function makeHeld(chats: Record<string, HeldInput>): CborValue {
  const out: Record<string, CborValue> = {};
  for (const [chat, h] of Object.entries(chats)) {
    out[chat] = { lastEntry: h.lastEntry ? Buffer.from(h.lastEntry, 'hex') : null, segment: h.segment ?? 0, lines: h.lines ?? 0, backed: [...new Set(h.backed ?? [])].sort().map((x) => Buffer.from(x, 'hex')) };
  }
  return out;
}
export function readHeld(v: unknown): Record<string, CutHeld> {
  const out: Record<string, CutHeld> = {};
  if (!isMap(v)) return out;
  for (const [chat, h] of Object.entries(v)) {
    if (!isMap(h)) continue;
    const last = isBytes(h.lastEntry, 32) ? hex(h.lastEntry) : null;
    const backed = Array.isArray(h.backed) ? h.backed.filter((x): x is Uint8Array => isBytes(x, 32)).map(hex) : [];
    out[chat] = { lastEntry: last, backed };
  }
  return out;
}

/** The roster seen by decide. `entries` is every roster entry the verifier holds (the same list that was fed to it). */
export function rosterView(verifier: RosterVerifier, entries: readonly SignedEntry[]): DecideRoster {
  const removes = new Map<string, SignedEntry>();
  const witnesses = new Map<string, SignedEntry[]>();
  for (const e of entries) {
    const id = hex(e.id);
    if (e.kind === 'remove') removes.set(id, e);
    else if (e.kind === 'witness' && !verifier.voided.has(id) && isMap(e.body) && isBytes(e.body.removal, 32)) {
      const k = hex(e.body.removal);
      (witnesses.get(k) ?? witnesses.set(k, []).get(k)!).push(e);
    }
  }
  const infoCache = new Map<string, RemovalInfo>();
  const infoOf = (id: string): RemovalInfo | null => {
    const hit = infoCache.get(id); if (hit) return hit;
    const r = removes.get(id); if (!r || !isMap(r.body)) return null;
    const info: RemovalInfo = {
      id, target: isBytes(r.body.target, 16) ? hex(r.body.target) : '', by: hex(r.device), cutoff: readHeld(r.body.cutoff),
      witnesses: (witnesses.get(id) ?? []).map((w) => ({ device: hex(w.device), held: readHeld((w.body as Record<string, unknown>).held) })),
    };
    infoCache.set(id, info); return info;
  };
  return {
    devices: () => [...verifier.devices.keys()],
    isKnown: (d) => verifier.devices.has(d),
    isRemoved: (d) => verifier.removed.has(d),
    removalsOf: (d) => verifier.removalsOf(d).map(infoOf).filter((x): x is RemovalInfo => x !== null),
  };
}
