// AES-256-GCM seal/open: published known-answer vectors, tamper refusals, length checks, and a run inside the real Electron binary.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { aeadOpen, aeadSeal } from './aead';
import { fromHex } from './bytes';

// SOURCE: McGrew and Viega, "The Galois/Counter Mode of Operation (GCM)", Appendix B (also reproduced in NIST's GCM validation
// examples), the 256-bit-key cases 13 to 16. Each vector is ct||tag as aead.ts lays it out.
const K0 = '00'.repeat(32);
const N0 = '00'.repeat(12);
const KF = 'feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308';
const NF = 'cafebabefacedbaddecaf888';
const P64 = 'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255';
const P60 = P64.slice(0, 120);
const VECTORS = [
  { name: 'case 13: empty plaintext', k: K0, n: N0, a: '', p: '', ct: '', tag: '530f8afbc74536b9a963b4f1c4cb738b' },
  { name: 'case 14: one zero block', k: K0, n: N0, a: '', p: '00'.repeat(16), ct: 'cea7403d4d606b6e074ec5d3baf39d18', tag: 'd0d1c8a799996bf0265b98b5d48ab919' },
  { name: 'case 15: four blocks, no aad', k: KF, n: NF, a: '', p: P64,
    ct: '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662898015ad', tag: 'b094dac5d93471bdec1a502270e3cc6c' },
  { name: 'case 16: 60 bytes with 20 bytes of aad', k: KF, n: NF, a: 'feedfacedeadbeeffeedfacedeadbeefabaddad2', p: P60,
    ct: '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662', tag: '76fc6ece0f4e1768cddf8853bb2d551b' },
];

describe('AES-256-GCM known answers (McGrew-Viega GCM spec, 256-bit key cases)', () => {
  for (const v of VECTORS) {
    it(`${v.name}: seals to the published ciphertext and tag, and opens back`, () => {
      const sealed = aeadSeal(fromHex(v.k), fromHex(v.n), fromHex(v.a), fromHex(v.p));
      expect(sealed.toString('hex')).toBe(v.ct + v.tag);
      expect(aeadOpen(fromHex(v.k), fromHex(v.n), fromHex(v.a), sealed).toString('hex')).toBe(v.p);
    });
  }
});

describe('aead refusals (fail closed, never garbled plaintext)', () => {
  const key = randomBytes(32), nonce = randomBytes(12), aad = Buffer.from('header'), pt = Buffer.from('a frame body');
  const sealed = aeadSeal(key, nonce, aad, pt);
  const flip = (b: Buffer, i: number): Buffer => { const c = Buffer.from(b); c[i] ^= 1; return c; };
  it('round trips and lays out ciphertext then a 16-byte tag', () => {
    expect(sealed.length).toBe(pt.length + 16);
    expect(aeadOpen(key, nonce, aad, sealed).equals(pt)).toBe(true);
  });
  it('refuses a changed ciphertext byte, a changed tag byte, other aad, another nonce, another key', () => {
    expect(() => aeadOpen(key, nonce, aad, flip(sealed, 0))).toThrow();
    expect(() => aeadOpen(key, nonce, aad, flip(sealed, sealed.length - 1))).toThrow();
    expect(() => aeadOpen(key, nonce, Buffer.from('headeR'), sealed)).toThrow();
    expect(() => aeadOpen(key, flip(nonce, 11), aad, sealed)).toThrow();
    expect(() => aeadOpen(flip(key, 0), nonce, aad, sealed)).toThrow();
  });
  it('refuses truncated input, including shorter than the tag and empty', () => {
    expect(() => aeadOpen(key, nonce, aad, sealed.subarray(0, sealed.length - 1))).toThrow();
    expect(() => aeadOpen(key, nonce, aad, sealed.subarray(0, 15))).toThrow(/shorter than the tag/);
    expect(() => aeadOpen(key, nonce, aad, Buffer.alloc(0))).toThrow(/shorter than the tag/);
  });
  it('refuses a key that is not 32 bytes and a nonce that is not 12, on both sides, instead of quietly using another cipher size', () => {
    for (const k of [randomBytes(16), randomBytes(24), randomBytes(31), randomBytes(33), Buffer.alloc(0)]) {
      expect(() => aeadSeal(k, nonce, aad, pt)).toThrow(/key must be 32/);
      expect(() => aeadOpen(k, nonce, aad, sealed)).toThrow(/key must be 32/);
    }
    for (const n of [randomBytes(8), randomBytes(11), randomBytes(13), randomBytes(16), Buffer.alloc(0)]) {
      expect(() => aeadSeal(key, n, aad, pt)).toThrow(/nonce must be 12/);
      expect(() => aeadOpen(key, n, aad, sealed)).toThrow(/nonce must be 12/);
    }
  });
});

// WHY this runs the REAL app runtime: the app is Electron, whose crypto library differs from plain Node's (it has no ChaCha20-Poly1305 at all, which broke the
// first real run while every plain-Node test passed). Skipped only where the Electron binary is not installed.
const electronBin = path.join(__dirname, '../../../../node_modules/electron/dist/electron');
describe('inside Electron itself', () => {
  it.skipIf(!existsSync(electronBin))('seals and opens natively with the same bytes as plain Node, in both directions, and reproduces a published vector', async () => {
    const key = randomBytes(32), nonce = randomBytes(12), aad = Buffer.from('aad'), pt = Buffer.from('frame body');
    // aead.ts is TypeScript: compile it to plain JavaScript and hand that to Electron's own Node. Its one local import (bytes.ts) is replaced by a two-line stand-in.
    const ts = await import('typescript');
    const js = ts.transpileModule(readFileSync(path.join(__dirname, 'aead.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const dir = mkdtempSync(path.join(tmpdir(), 'aead-'));
    try {
      writeFileSync(path.join(dir, 'aead.js'), js);
      writeFileSync(path.join(dir, 'bytes.js'), 'exports.toBuf = (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength);');
      const v = VECTORS[3];
      const run = `
        const m = require(${JSON.stringify(path.join(dir, 'aead.js'))});
        const h = (s) => Buffer.from(s, 'hex');
        const sealed = m.aeadSeal(h('${key.toString('hex')}'), h('${nonce.toString('hex')}'), Buffer.from('aad'), Buffer.from('frame body'));
        const fromNode = h('${aeadSeal(key, nonce, aad, pt).toString('hex')}');
        const opened = m.aeadOpen(h('${key.toString('hex')}'), h('${nonce.toString('hex')}'), Buffer.from('aad'), fromNode).toString();
        const kat = m.aeadSeal(h('${v.k}'), h('${v.n}'), h('${v.a}'), h('${v.p}')).toString('hex');
        let refused = false; try { const t = Buffer.from(fromNode); t[0] ^= 1; m.aeadOpen(h('${key.toString('hex')}'), h('${nonce.toString('hex')}'), Buffer.from('aad'), t); } catch { refused = true; }
        console.log(JSON.stringify({ sealed: sealed.toString('hex'), opened, kat, refused }));`;
      const out = JSON.parse(execFileSync(electronBin, ['-e', run], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' }).trim());
      expect(out.sealed).toBe(aeadSeal(key, nonce, aad, pt).toString('hex'));
      expect(out.opened).toBe('frame body');
      expect(out.kat).toBe(v.ct + v.tag);
      expect(out.refused).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
