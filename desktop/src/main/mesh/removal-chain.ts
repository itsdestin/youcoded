// How a removed device checks that it was removed, from the relay's refusal. The relay hands it the signed ADD and REMOVE STATEMENTS it accepted up to and including this device's own removal.
//
// WHY statements and not the device-list entries: the entries travel sealed under the set's secrets, which a device that was away (or removed) may not hold, and by senders it does not know yet, so they
// cannot be served or read in the common case (a tablet in a drawer, removed by a phone that joined after the tablet was last on). The statements are plain signed data the relay already checks
// when it accepts a change, so they can be checked with signatures alone and with no secret. This is a deliberately small ordered pass (not the roster verifier): it only asks "was my remover a member,
// admitted by a chain of members I already trust, when it signed my removal?", and it learns the public keys of the devices added meanwhile and nothing else (no names, no chats, nothing after the removal).
// The signature check is the app's own (rosterStatementMessage + verifySig), the same bytes the relay and every device use.
import { deviceIdFor, verifySig } from './crypto/identity';
import { rosterStatementMessage } from './crypto/relay-auth';
import { toHex } from './crypto/bytes';

/** A set holds at most MAX_KNOWN_KEYS (60) keys over its life, each added once and removed at most once, so its whole history is under 120 statements: a longer chain is not an honest one. */
export const MAX_CHAIN = 128;
export type ChainVerdict = { ok: true; by: string } | { ok: false; why: 'too-long' | 'does-not-check-out' };

const isHex = (x: unknown, n: number): x is string => typeof x === 'string' && x.length === n && /^[0-9a-f]+$/.test(x);

/**
 * `trusted`: the devices this device's own roster lists as members now (hex id -> signing key): the only keys it already trusts. Returns who removed it, or why the chain is not believed.
 * Statements after this device's own removal are never read; a statement from a signer not trusted at that point adds no trust; a bad signature from a trusted signer ends the check; its own removal
 * counts only if it was signed by a device that was trusted, and not yet removed, at that point.
 */
export function checkRemovalChain(o: { room: Buffer; self: Buffer; trusted: ReadonlyMap<string, Buffer>; chain: unknown }): ChainVerdict {
  // WHY a verdict for everything (never a throw): whatever the relay sends, the answer is yes with a name, or no with a reason that `removalNotBelieved` can show
  try { return checkChain(o); } catch { return { ok: false, why: 'does-not-check-out' }; /* benign: anything that makes the check itself fail (a value that cannot be encoded, an element that is not an object) is a chain that does not check out */ }
}
function checkChain(o: { room: Buffer; self: Buffer; trusted: ReadonlyMap<string, Buffer>; chain: unknown }): ChainVerdict {
  const no = (why: 'too-long' | 'does-not-check-out'): ChainVerdict => ({ ok: false, why });
  if (!Array.isArray(o.chain) || o.chain.length === 0) return no('does-not-check-out');
  if (o.chain.length > MAX_CHAIN) return no('too-long');
  const trusted = new Map(o.trusted);
  const everRemoved = new Set<string>();
  const self = toHex(o.self);
  for (const raw of o.chain as unknown[]) {
    if (typeof raw !== 'object' || raw === null) return no('does-not-check-out');
    const s = raw as { kind?: unknown; signer?: unknown; target?: unknown; targetKey?: unknown; entry?: unknown; seen?: unknown; at?: unknown; sig?: unknown };
    if ((s.kind !== 'add' && s.kind !== 'remove') || !isHex(s.signer, 32) || !isHex(s.target, 32) || !isHex(s.entry, 64) || !isHex(s.sig, 128) || !Array.isArray(s.seen) || s.seen.length < 1 || s.seen.length > 64 || !s.seen.every((x) => isHex(x, 64)) || !Number.isSafeInteger(s.at) || (s.at as number) < 0) return no('does-not-check-out');
    if (s.kind === 'add' ? !isHex(s.targetKey, 64) : s.targetKey !== undefined) return no('does-not-check-out');
    const ownRemoval = s.kind === 'remove' && s.target === self;
    const key = trusted.get(s.signer);
    if (!key || s.signer === self) {
      // a signer this device has no reason to trust (never introduced by a trusted member, or already removed): its statement adds nothing, and a removal of this device by it proves nothing
      if (ownRemoval) return no('does-not-check-out');
      continue;
    }
    const msg = rosterStatementMessage({ kind: s.kind, room: o.room, signer: Buffer.from(s.signer, 'hex'), target: Buffer.from(s.target, 'hex'), targetKey: s.kind === 'add' ? Buffer.from(s.targetKey as string, 'hex') : null, entry: Buffer.from(s.entry, 'hex'), seen: (s.seen as string[]).map((x) => Buffer.from(x, 'hex')), at: s.at as number });
    if (!verifySig(key, msg, Buffer.from(s.sig, 'hex'))) return no('does-not-check-out');
    if (s.kind === 'add') {
      const tk = Buffer.from(s.targetKey as string, 'hex');
      if (toHex(deviceIdFor(tk)) !== s.target) return no('does-not-check-out');
      if (!trusted.has(s.target) && !everRemoved.has(s.target)) trusted.set(s.target, tk); // a key is never added twice or brought back
    } else {
      if (ownRemoval) return { ok: true, by: s.signer };
      trusted.delete(s.target); everRemoved.add(s.target);
    }
  }
  return no('does-not-check-out'); // the chain ended without this device's own removal
}
