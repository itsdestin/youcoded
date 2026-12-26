// A set secret that arrives while the disk refuses must be saved by the retry, before the frame is acknowledged.
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

describe('mesh: saving a new set secret', () => {
  it('a failed save is tried again: the secret is still there after a restart', async () => {
    W = serviceWorld(['A', 'B', 'C']);
    const A = await W.boot('A'); const B = await W.boot('B'); const C = await W.boot('C');
    await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
    await W.until(() => B.svc.status().activeDevices.length === 3 && B.svc.status().currentGeneration === A.svc.status().currentGeneration, 'B is up to date', 60_000);
    const before = B.svc.status().generations.length;
    const keys = (B.svc as unknown as { keys: { update: (f: unknown) => Promise<unknown> } }).keys;
    const real = keys.update.bind(keys);
    let failed = false;
    keys.update = async (f) => { if (!failed && /persistBook/.test(new Error().stack ?? '')) { failed = true; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } return real(f); };
    await W.during(A.svc.removeDevice(C.svc.status().deviceId), 'A removes C');
    await W.until(() => failed && B.svc.status().generations.length > before, 'B has the new secret in memory', 60_000);
    await W.elapse(30_000, 1_000);   // the retry
    await W.stop('A'); await W.stop('C'); await W.stop('B');   // nobody left to send it again
    expect((await W.boot('B')).svc.status().generations.length).toBeGreaterThan(before);
  }, 120_000);

  it('a save asked for while another is running does its own: the caller may acknowledge only what is on disk', async () => {
    W = serviceWorld(['A', 'B', 'C']);
    const A = await W.boot('A'); const B = await W.boot('B'); const C = await W.boot('C');
    await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
    await W.until(() => B.svc.status().activeDevices.length === 3 && B.svc.status().currentGeneration === A.svc.status().currentGeneration, 'B is up to date', 60_000);
    const keys = (B.svc as unknown as { keys: { update: (f: unknown) => Promise<unknown> } }).keys;
    const real = keys.update.bind(keys);
    let saves = 0; let failFirst: (() => void) | undefined;
    keys.update = (f) => {
      if (!/persistBook/.test(new Error().stack ?? '')) return real(f);
      return ++saves === 1 ? new Promise((_, no) => { failFirst = () => no(Object.assign(new Error('disk full'), { code: 'ENOSPC' })); }) : real(f);
    };
    await W.during(A.svc.removeDevice(C.svc.status().deviceId), 'A removes C');
    await W.until(() => saves > 0, 'B starts saving the new secret', 60_000);
    await (B.svc.deviceOwner as unknown as { persistBook: () => Promise<void> }).persistBook();
    expect(saves).toBeGreaterThan(1);   // the first is still running
    failFirst?.();
    await W.elapse(5_000);
  }, 120_000);
});
