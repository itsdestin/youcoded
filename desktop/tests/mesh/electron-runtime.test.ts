// The mesh's crypto and durable-file code, run INSIDE the Electron binary the app really uses.
// WHY: ~28,000 tests passed in plain Node while the first real run of the app failed on every send, because Electron's crypto library has no ChaCha20-Poly1305 (Node has).
// Skipped only where the Electron binary is not installed. Each step below is a capability the mesh depends on; a new one belongs in helpers/electron-crypto-probe.cjs.
import { beforeAll, describe, expect, it } from 'vitest';
import { createCipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const desktop = path.join(__dirname, '../..');
const electronBin = path.join(desktop, 'node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const PKCS8_ED = Buffer.from('302e020100300506032b657004220420', 'hex');
const PKCS8_X = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X = Buffer.from('302a300506032b656e032100', 'hex');
const raw = (k: ReturnType<typeof createPublicKey>): Buffer => (k.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32);

describe.skipIf(!existsSync(electronBin))('mesh code inside the Electron runtime', () => {
  const run = (): { electron: string | null; steps: Record<string, unknown>; fatal?: string } => {
    const out = execFileSync(electronBin, [path.join(__dirname, 'helpers/electron-crypto-probe.cjs'), desktop], {
      cwd: desktop, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 120_000,
    });
    return JSON.parse(out.split('\n').find((l) => l.startsWith('PROBE '))!.slice(6));
  };
  // (not in the body of the block: that runs even where the block is skipped)
  let probe: ReturnType<typeof run>;
  beforeAll(() => { probe = run(); }, 180_000);

  it('really ran in Electron and every step finished', () => {
    expect(probe.fatal).toBeUndefined();
    expect(probe.electron).toBeTruthy();
    const failed = Object.entries(probe.steps).filter(([, v]) => typeof v === 'string' && v.startsWith('FAILED'));
    expect(failed).toEqual([]);
  });
  it('seals a frame to the same bytes AES-256-GCM makes in plain Node', () => {
    const c = createCipheriv('aes-256-gcm', Buffer.alloc(32, 7), Buffer.alloc(12, 3), { authTagLength: 16 });
    c.setAAD(Buffer.from('aad'));
    const want = Buffer.concat([c.update(Buffer.from('frame body')), c.final(), c.getAuthTag()]).toString('hex');
    expect(probe.steps.aead).toBe(want);
  });
  it('hashes, key derivation, signatures and key agreement agree with plain Node', () => {
    expect(probe.steps.sha256).toBe(createHash('sha256').update('x').digest('hex'));
    expect(probe.steps.sha512).toBe(createHash('sha512').update('x').digest('hex'));
    expect(probe.steps.hkdf).toBe(Buffer.from(hkdfSync('sha256', Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.from('i'), 42)).toString('hex'));
    expect(probe.steps.hmac).toBe(createHmac('sha256', Buffer.alloc(32, 4)).update('d').digest('hex'));
    const seed = Buffer.alloc(32, 9);
    const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED, seed]), format: 'der', type: 'pkcs8' });
    const pub = raw(createPublicKey(priv));
    const sig = sign(null, Buffer.from('m'), priv);
    expect(probe.steps.ed25519).toBe(`${pub.toString('hex')}:${sig.toString('hex')}`); // Ed25519 signatures are deterministic
    const a = createPrivateKey({ key: Buffer.concat([PKCS8_X, Buffer.alloc(32, 5)]), format: 'der', type: 'pkcs8' });
    const b = createPrivateKey({ key: Buffer.concat([PKCS8_X, Buffer.alloc(32, 6)]), format: 'der', type: 'pkcs8' });
    const bPub = createPublicKey({ key: Buffer.concat([SPKI_X, raw(createPublicKey(b))]), format: 'der', type: 'spki' });
    expect(probe.steps.x25519).toBe(Buffer.from(diffieHellman({ privateKey: a, publicKey: bPub })).toString('hex'));
  });
  it('writes a durable file and runs a whole pairing and one sealed frame', () => {
    expect(probe.steps['durable-file']).toBe(true);
    expect(probe.steps['pairing-and-frame']).toBe(true);
  });
});
