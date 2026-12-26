// The relay's side of the sign-in challenge, for the pretend relay and the crypto tests (the real one is the Worker's src/mesh/auth.ts).
import { random, toHex, type Bytes } from '../../src/main/mesh/crypto/bytes';
import { verifySig } from '../../src/main/mesh/crypto/identity';
import { relayAuthMessage as message, type RelayAuthResponse, type RelayChallenge } from '../../src/main/mesh/crypto/relay-auth';

export const CHALLENGE_LIFETIME_MS = 30_000;
const MAX_PENDING = 1024;

export type RelayVerdict = { ok: true; room: Buffer; dev: Buffer } | { ok: false; why: 'stale-or-unknown-nonce' | 'not-on-roster' | 'bad-signature' | 'malformed' };

/** Relay side (also what the worker's logic will be ported from). */
export class RelayAuthVerifier {
  private readonly pending = new Map<string, number>();
  constructor(
    private readonly aud: string,
    /** Return the device's signing key if `dev` is on `room`'s roster, else undefined. */
    private readonly lookup: (room: Buffer, dev: Buffer) => Bytes | undefined,
    private readonly now: () => number = Date.now,
  ) {}
  challenge(): RelayChallenge {
    const nonce = random(32);
    // Bounded memory: an unauthenticated peer can request challenges, so the oldest are dropped.
    if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
    this.pending.set(toHex(nonce), this.now());
    return { aud: this.aud, nonce };
  }
  verify(resp: RelayAuthResponse): RelayVerdict {
    if (!(resp?.nonce instanceof Uint8Array) || !(resp.room instanceof Uint8Array) || !(resp.dev instanceof Uint8Array) || !(resp.sig instanceof Uint8Array)) return { ok: false, why: 'malformed' };
    // WHY first: the nonce is attacker-sized; check its length before any hex-encoding or map lookup.
    if (resp.nonce.length !== 32 || resp.room.length !== 32 || resp.dev.length !== 16) return { ok: false, why: 'malformed' };
    const k = toHex(resp.nonce);
    const t = this.pending.get(k);
    this.pending.delete(k); // single use, even on failure
    if (t === undefined || this.now() - t > CHALLENGE_LIFETIME_MS) return { ok: false, why: 'stale-or-unknown-nonce' };
    const signKey = this.lookup(Buffer.from(resp.room), Buffer.from(resp.dev));
    if (!signKey) return { ok: false, why: 'not-on-roster' };
    return verifySig(signKey, message(this.aud, resp.room, resp.nonce, resp.dev), resp.sig)
      ? { ok: true, room: Buffer.from(resp.room), dev: Buffer.from(resp.dev) }
      : { ok: false, why: 'bad-signature' };
  }
}
