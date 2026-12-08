import { describe, expect, it, vi } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chachaOpenJs, chachaSealJs } from './chacha-js';

const native = (key: Buffer, nonce: Buffer, aad: Buffer, pt: Buffer): Buffer => {
  const c = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  c.setAAD(aad, { plaintextLength: pt.length });
  return Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
};

describe('plain-JavaScript ChaCha20-Poly1305 (used where the app runtime has no built-in one)', () => {
  it('matches the RFC 8439 section 2.8.2 test vector', () => {
    const key = Buffer.from('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f', 'hex');
    const nonce = Buffer.from('070000004041424344454647', 'hex');
    const aad = Buffer.from('50515253c0c1c2c3c4c5c6c7', 'hex');
    const pt = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
    const out = chachaSealJs(key, nonce, aad, pt);
    expect(out.subarray(out.length - 16).toString('hex')).toBe('1ae10b594f09e26a7e902ecbd0600691');
    expect(chachaOpenJs(key, nonce, aad, out).equals(pt)).toBe(true);
  });

  it('produces the same bytes as the built-in cipher for many lengths, and opens what it sealed', () => {
    for (const len of [0, 1, 15, 16, 17, 63, 64, 65, 200, 1000]) {
      const key = randomBytes(32), nonce = randomBytes(12), aad = randomBytes(len % 40), pt = randomBytes(len);
      const a = chachaSealJs(key, nonce, aad, pt);
      expect(a.equals(native(key, nonce, aad, pt))).toBe(true);
      expect(chachaOpenJs(key, nonce, aad, a).equals(pt)).toBe(true);
    }
  });

  it('refuses a changed byte, a changed AAD and a truncated message', () => {
    const key = randomBytes(32), nonce = randomBytes(12), aad = Buffer.from('a'), pt = Buffer.from('hello');
    const s = chachaSealJs(key, nonce, aad, pt);
    const bad = Buffer.from(s); bad[0] ^= 1;
    expect(() => chachaOpenJs(key, nonce, aad, bad)).toThrow();
    expect(() => chachaOpenJs(key, nonce, Buffer.from('b'), s)).toThrow();
    expect(() => chachaOpenJs(key, nonce, aad, s.subarray(0, 5))).toThrow();
  });

  // WHY: aead.ts must pick the fallback by itself when the runtime has no built-in cipher, and then interoperate byte for byte with a device that does.
  it('aead.ts seals and opens through the fallback when the runtime offers no ChaCha20-Poly1305, with the same bytes as a runtime that does', async () => {
    const key = randomBytes(32), nonce = randomBytes(12), aad = Buffer.from('aad'), pt = Buffer.from('frame body');
    const want = native(key, nonce, aad, pt);
    vi.resetModules();
    vi.doMock('node:crypto', async (orig) => { const real = await orig<typeof import('node:crypto')>(); return { ...real, getCiphers: () => real.getCiphers().filter((c) => !c.includes('chacha')), createCipheriv: () => { throw new Error('Unknown cipher'); }, createDecipheriv: () => { throw new Error('Unknown cipher'); } }; });
    try {
      const m = await import('./aead');
      const sealed = m.aeadSeal(key, nonce, aad, pt);
      expect(sealed.equals(want)).toBe(true);
      expect(m.aeadOpen(key, nonce, aad, want).equals(pt)).toBe(true);
    } finally { vi.doUnmock('node:crypto'); vi.resetModules(); }
  });

  // WHY this runs the REAL app runtime: every other test runs in plain Node, which HAS the cipher, so the first real run of the app (Electron, which lacks it) failed with "Unknown cipher"
  // on every send while 28,000 tests passed. Skipped only where the Electron binary is not installed.
  const electronBin = path.join(__dirname, '../../../../node_modules/electron/dist/electron');
  it.skipIf(!existsSync(electronBin))('computes the right bytes when run inside Electron itself (the runtime the app really uses)', async () => {
    const key = randomBytes(32), nonce = randomBytes(12), aad = Buffer.from('aad'), pt = Buffer.from('frame body');
    const want = native(key, nonce, aad, pt).toString('hex');
    // chacha-js.ts is TypeScript: compile it to plain JavaScript and hand that to Electron's own Node
    const ts = await import('typescript');
    const js = ts.transpileModule(readFileSync(path.join(__dirname, 'chacha-js.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const dir = mkdtempSync(path.join(tmpdir(), 'chacha-'));
    try {
      writeFileSync(path.join(dir, 'chacha-js.cjs'), js);
      const run = `const m = require(${JSON.stringify(path.join(dir, 'chacha-js.cjs'))}); const k = Buffer.from('${key.toString('hex')}','hex'); const n = Buffer.from('${nonce.toString('hex')}','hex'); console.log(m.chachaSealJs(k, n, Buffer.from('aad'), Buffer.from('frame body')).toString('hex'));`;
      const out = execFileSync(electronBin, ['-e', run], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' }).trim();
      expect(out).toBe(want);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
