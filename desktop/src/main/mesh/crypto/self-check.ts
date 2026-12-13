// Startup self-check: do the two curves the Mesh stands on (Ed25519 signatures, X25519 key agreement) actually work in THIS runtime?
//
// WHY: the phone runtimes ship their own Node/OpenSSL builds (nodejs-mobile on iPhone). If one lacks either curve, every pairing and every frame would fail one at a time and half-way
// through; one honest check at start lets the Mesh refuse up front, with a named reason, before it writes a key, a folder or a socket.
import { ed25519PublicFromSeed, ed25519Sign, ed25519Verify, x25519Dh, x25519PublicFromSecret } from './curves';

export interface CurveOps {
  ed25519PublicFromSeed: typeof ed25519PublicFromSeed; ed25519Sign: typeof ed25519Sign; ed25519Verify: typeof ed25519Verify;
  x25519PublicFromSecret: typeof x25519PublicFromSecret; x25519Dh: typeof x25519Dh;
}
const REAL: CurveOps = { ed25519PublicFromSeed, ed25519Sign, ed25519Verify, x25519PublicFromSecret, x25519Dh };

/** The typed reason a Mesh refuses to start for. */
export const CRYPTO_UNAVAILABLE = 'crypto-unavailable';

/** Sign and verify with a fixed seed, and agree a shared secret both ways. Never throws: false means "this runtime cannot do the Mesh's cryptography". `ops` is a test seam (a failing crypto). */
export function curvesWork(ops: CurveOps = REAL): boolean {
  try {
    const seedA = Buffer.alloc(32, 7); const seedB = Buffer.alloc(32, 9); const msg = Buffer.from('mesh-self-check');
    const pub = ops.ed25519PublicFromSeed(seedA);
    const sig = ops.ed25519Sign(seedA, msg);
    if (!ops.ed25519Verify(pub, msg, sig) || ops.ed25519Verify(pub, Buffer.from('other'), sig)) return false; // a verify that says yes to anything is as broken as one that always says no
    const pa = ops.x25519PublicFromSecret(seedA); const pb = ops.x25519PublicFromSecret(seedB);
    const ab = ops.x25519Dh(seedA, pb); const ba = ops.x25519Dh(seedB, pa);
    return ab.length === 32 && ab.equals(ba);
  } catch {
    return false; // benign: any failure here IS the answer (the curves do not work); the caller records the typed reason
  }
}
