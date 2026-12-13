// Startup self-check of Ed25519/X25519: real crypto passes; a failing or lying crypto makes the Mesh refuse with a typed reason and start nothing.
import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { curvesWork, type CurveOps } from '../../src/main/mesh/crypto/self-check';
import * as real from '../../src/main/mesh/crypto/curves';
import { startMeshIfEnabled, stopMeshForQuit } from '../../src/main/mesh/boot-hook';
import { meshOffState, setMeshStartFailed } from '../../src/main/mesh/active';
import { fakeSafeStorage, tmp } from './helpers';

const ops = (over: Partial<CurveOps>): CurveOps => ({ ...real, ...over });
afterEach(async () => { setMeshStartFailed(false); await stopMeshForQuit(2000); delete process.env.YOUCODED_MESH; });

describe('curvesWork', () => {
  it('passes on this runtime', () => { expect(curvesWork()).toBe(true); });
  it('fails when a curve throws', () => { expect(curvesWork(ops({ x25519Dh: () => { throw new Error('no x25519'); } }))).toBe(false); });
  it('fails when signing is unavailable', () => { expect(curvesWork(ops({ ed25519Sign: () => { throw new Error('no ed25519'); } }))).toBe(false); });
  it('fails when verify says yes to anything', () => { expect(curvesWork(ops({ ed25519Verify: () => true }))).toBe(false); });
  it('fails when the two sides do not agree', () => { let n = 0; expect(curvesWork(ops({ x25519Dh: () => Buffer.alloc(32, n++) }))).toBe(false); });
});

describe('boot refuses', () => {
  it('with the switch on and failing crypto: no start, a typed reason in the state, nothing written', async () => {
    const userData = tmp('selfcheck-');
    fs.writeFileSync(path.join(userData, 'mesh-switch.json'), '{"enabled":true}');
    const h = await startMeshIfEnabled({ userData, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: false, curveCheck: () => false });
    expect(h).toBeNull();
    expect(meshOffState()).toEqual({ on: true, startFailed: true, startFailedReason: 'crypto-unavailable' });
    expect(fs.readdirSync(userData)).toEqual(['mesh-switch.json']);   // no key file, no phase file, no mesh folder
  });
});
