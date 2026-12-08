// AES-256-GCM (NIST SP 800-38D, 96-bit nonce, 128-bit tag) from node:crypto, in ONE place.
// WHY AES-GCM and not ChaCha20-Poly1305: the desktop app runs in Electron, whose crypto library (BoringSSL) has no
// 'chacha20-poly1305' for createCipheriv. AES-256-GCM is native, and hardware-fast, in Electron AND in plain Node (the
// Android app runs this same code under Node). One cipher, no fallback, no probing: a missing cipher is a loud failure.
// WHY one place: every caller (frames, HPKE, pairing, direct) must use the same tag length and the same
// "ciphertext || tag" layout.
// NONCE RULE (critical for GCM: a repeat leaks the XOR of two plaintexts AND the authentication key): a (key, nonce) pair
// must never encrypt two messages. Callers guarantee it (frames.ts: per-session key + counter; direct/proto.ts: per-direction
// key + counter, one-shot keys in the handshake; pairing.ts: per-direction key + message index; hpke.ts: fresh key per seal).
// Each family has a test asserting it (tests/mesh/aead-nonce-safety.test.ts).
import { createCipheriv, createDecipheriv } from 'node:crypto';
import { toBuf, type Bytes } from './bytes';

// WHY not exported: only this file needs them; knip counts a dormant export as dead code.
const KEY_LENGTH = 32;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

// WHY explicit checks: node would also accept other key sizes (AES-128/192 by key length) or odd IV lengths and quietly
// change the cipher; a wrong-sized input here is always a caller bug and must fail closed with a clear message.
function check(key: Bytes, nonce: Bytes): void {
  if (key.length !== KEY_LENGTH) throw new Error(`aead: key must be ${KEY_LENGTH} bytes`);
  if (nonce.length !== NONCE_LENGTH) throw new Error(`aead: nonce must be ${NONCE_LENGTH} bytes`);
}

export function aeadSeal(key: Bytes, nonce: Bytes, aad: Bytes, plaintext: Bytes): Buffer {
  check(key, nonce);
  const c = createCipheriv('aes-256-gcm', toBuf(key), toBuf(nonce), { authTagLength: TAG_LENGTH });
  c.setAAD(toBuf(aad));
  return Buffer.concat([c.update(toBuf(plaintext)), c.final(), c.getAuthTag()]);
}

/** Throws a plain Error on authentication failure; callers translate it to their own typed error. */
export function aeadOpen(key: Bytes, nonce: Bytes, aad: Bytes, ciphertextAndTag: Bytes): Buffer {
  check(key, nonce);
  const ct = toBuf(ciphertextAndTag);
  if (ct.length < TAG_LENGTH) throw new Error('aead: input shorter than the tag');
  const body = ct.subarray(0, ct.length - TAG_LENGTH);
  const d = createDecipheriv('aes-256-gcm', toBuf(key), toBuf(nonce), { authTagLength: TAG_LENGTH });
  d.setAAD(toBuf(aad));
  d.setAuthTag(ct.subarray(ct.length - TAG_LENGTH));
  return Buffer.concat([d.update(body), d.final()]);
}
