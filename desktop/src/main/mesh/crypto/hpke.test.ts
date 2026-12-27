// HPKE base mode with AES-256-GCM: the RFC 9180 A.2 key exchange, an independently computed full vector, plus tamper checks.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hpkeOpen, hpkeOpenSealed, hpkeSeal, hpkeSealWithEphemeral } from './hpke';
import { x25519PublicFromSecret } from './curves';
import { MeshCryptoError } from './errors';
import { fromHex } from './bytes';

describe('HPKE', () => {
  // WHY the ciphertext is not RFC bytes: RFC 9180 has no DHKEM(X25519) + AES-256-GCM vector, so the A.2 inputs (X25519 keys, info, aad, plaintext) are reused.
  // The encapsulated key is the RFC's own (the key exchange is the same for every cipher suite). The ciphertext was computed by a separate implementation
  // (Python `cryptography` AESGCM plus a from-the-RFC key schedule, written independently of hpke.ts).
  it('the encapsulated key matches RFC 9180 A.2 and the AES-256-GCM ciphertext matches an independent computation, byte for byte', () => {
    const info = fromHex('4f6465206f6e2061204772656369616e2055726e');
    const skEm = fromHex('f4ec9b33b792c372c1d2c2063507b684ef925b8c75a42dbcbf57d63ccd381600');
    const pkRm = fromHex('4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a');
    const skRm = fromHex('8057991eef8f1f1af18f4a9491d16a1ce333f695d4db8e38da75975c4478e0fb');
    const pt = fromHex('4265617574792069732074727574682c20747275746820626561757479');
    const aad = fromHex('436f756e742d30');
    const { enc, ct } = hpkeSealWithEphemeral(pkRm, info, aad, pt, skEm);
    expect(enc.toString('hex')).toBe('1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a');
    expect(ct.toString('hex')).toBe('64d58422a43fce86ccaa4dbc3dcae297e719eb0b0815f9c2c7d18345ce1881ac91cacfe99b24f9339ccf8388c2');
    expect(hpkeOpen(skRm, enc, info, aad, ct).toString('hex')).toBe(pt.toString('hex'));
  });
  it('round trip; tampering, wrong aad, wrong info and wrong key are all auth-failed', () => {
    const sk = randomBytes(32);
    const pk = x25519PublicFromSecret(sk);
    const sealed = hpkeSeal(pk, Buffer.from('info'), Buffer.from('aad'), Buffer.from('secret'));
    expect(hpkeOpenSealed(sk, sealed, Buffer.from('info'), Buffer.from('aad')).toString()).toBe('secret');
    const t = Buffer.from(sealed);
    t[40] ^= 1;
    const codes = [
      () => hpkeOpenSealed(sk, t, Buffer.from('info'), Buffer.from('aad')),
      () => hpkeOpenSealed(sk, sealed, Buffer.from('info'), Buffer.from('other')),
      () => hpkeOpenSealed(sk, sealed, Buffer.from('other'), Buffer.from('aad')),
      () => hpkeOpenSealed(randomBytes(32), sealed, Buffer.from('info'), Buffer.from('aad')),
    ].map((f) => { try { f(); return 'no-throw'; } catch (e) { return (e as MeshCryptoError).code; } });
    expect(codes).toEqual(['auth-failed', 'auth-failed', 'auth-failed', 'auth-failed']);
  });
  it('short or low-order input is a typed error', () => {
    const sk = randomBytes(32);
    for (const sealed of [Buffer.alloc(0), Buffer.alloc(40), Buffer.alloc(48, 0)]) {
      expect(() => hpkeOpenSealed(sk, sealed, Buffer.alloc(0), Buffer.alloc(0))).toThrowError(MeshCryptoError);
    }
  });
});
