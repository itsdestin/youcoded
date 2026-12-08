// ChaCha20-Poly1305 (RFC 8439) in plain JavaScript.
// WHY this file exists: Electron's bundled crypto library does not offer 'chacha20-poly1305' to node:crypto (getCiphers() has no chacha at all; createCipheriv throws "Unknown cipher"),
// while plain Node (the unit tests, Android's bundled Node) does. Every sealed frame, pairing message and key wrap goes through aead.ts, so on the real desktop app no device could
// send anything. This is the same algorithm and the same bytes, only slower (frames are small), and aead.ts uses it ONLY when the built-in one is missing.
import { timingSafeEqual } from 'node:crypto';

const rotl = (v: number, n: number): number => ((v << n) | (v >>> (32 - n))) >>> 0;
const SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];

/** One 64-byte ChaCha20 block for (key, counter, nonce). */
function block(key: Buffer, counter: number, nonce: Buffer): Buffer {
  const s = new Uint32Array(16);
  s.set(SIGMA, 0);
  for (let i = 0; i < 8; i++) s[4 + i] = key.readUInt32LE(i * 4);
  s[12] = counter >>> 0;
  for (let i = 0; i < 3; i++) s[13 + i] = nonce.readUInt32LE(i * 4);
  const x = Uint32Array.from(s);
  const qr = (a: number, b: number, c: number, d: number): void => {
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 16);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 12);
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 8);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 7);
  };
  for (let r = 0; r < 10; r++) {
    qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
    qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
  }
  const out = Buffer.alloc(64);
  for (let i = 0; i < 16; i++) out.writeUInt32LE((x[i] + s[i]) >>> 0, i * 4);
  return out;
}

function xorStream(key: Buffer, nonce: Buffer, startCounter: number, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length);
  for (let off = 0, c = startCounter; off < data.length; off += 64, c++) {
    const ks = block(key, c, nonce);
    const n = Math.min(64, data.length - off);
    for (let i = 0; i < n; i++) out[off + i] = data[off + i] ^ ks[i];
  }
  return out;
}

const P = (1n << 130n) - 5n;
const leBig = (b: Buffer): bigint => { let v = 0n; for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]); return v; };

function poly1305(otk: Buffer, msg: Buffer): Buffer {
  const r = leBig(otk.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  const sKey = leBig(otk.subarray(16, 32));
  let h = 0n;
  for (let off = 0; off < msg.length; off += 16) {
    const chunk = msg.subarray(off, Math.min(off + 16, msg.length));
    h = ((h + (leBig(chunk) | (1n << BigInt(8 * chunk.length)))) * r) % P;
  }
  const t = (h + sKey) & ((1n << 128n) - 1n);
  const tag = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) tag[i] = Number((t >> BigInt(8 * i)) & 0xffn);
  return tag;
}

function macInput(aad: Buffer, ct: Buffer): Buffer {
  const pad = (n: number): Buffer => Buffer.alloc((16 - (n % 16)) % 16);
  const lens = Buffer.alloc(16);
  lens.writeBigUInt64LE(BigInt(aad.length), 0);
  lens.writeBigUInt64LE(BigInt(ct.length), 8);
  return Buffer.concat([aad, pad(aad.length), ct, pad(ct.length), lens]);
}

/** Returns ciphertext || 16-byte tag, the same layout as aead.ts. */
export function chachaSealJs(key: Buffer, nonce: Buffer, aad: Buffer, plaintext: Buffer): Buffer {
  const otk = block(key, 0, nonce).subarray(0, 32);
  const ct = xorStream(key, nonce, 1, plaintext);
  return Buffer.concat([ct, poly1305(otk, macInput(aad, ct))]);
}

/** Throws a plain Error when the tag does not match (like the built-in one). */
export function chachaOpenJs(key: Buffer, nonce: Buffer, aad: Buffer, ctAndTag: Buffer): Buffer {
  if (ctAndTag.length < 16) throw new Error('Unsupported state or unable to authenticate data');
  const ct = ctAndTag.subarray(0, ctAndTag.length - 16);
  const tag = ctAndTag.subarray(ctAndTag.length - 16);
  const otk = block(key, 0, nonce).subarray(0, 32);
  if (!timingSafeEqual(poly1305(otk, macInput(aad, ct)), tag)) throw new Error('Unsupported state or unable to authenticate data');
  return xorStream(key, nonce, 1, ct);
}
