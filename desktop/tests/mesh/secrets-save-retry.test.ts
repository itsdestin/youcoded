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
    const keys = (B.svc as unknown as { keys: { update: (f: unknown, saved?: unknown) => Promise<unknown> } }).keys;
    const real = keys.update.bind(keys);
    let failed = false;
    keys.update = async (f, taken) => { if (!failed && /persistBook/.test(new Error().stack ?? '')) { failed = true; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } return real(f, taken); };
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
    const keys = (B.svc as unknown as { keys: { update: (f: unknown, saved?: unknown) => Promise<unknown> } }).keys;
    const real = keys.update.bind(keys);
    const hung: (() => void)[] = []; let hang = true; let saved = 0;
    keys.update = async (f, taken) => {
      if (!/persistBook/.test(new Error().stack ?? '')) return real(f, taken);
      if (hang) return new Promise((_, no) => { hung.push(() => no(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))); });
      saved++; return real(f, taken);
    };
    const had = B.svc.status().generations.length;
    await W.during(A.svc.removeDevice(C.svc.status().deviceId), 'A removes C');
    await W.until(() => hung.length > 0 && B.svc.status().generations.length > had, 'B is saving the new secret', 60_000);
    await W.elapse(5_000);
    hang = false;
    await (B.svc.deviceOwner as unknown as { persistBook: () => Promise<void> }).persistBook();
    expect(saved).toBe(1);   // the earlier saves are still running
    for (const fail of hung) fail();
    await W.elapse(5_000);
  }, 120_000);
});
