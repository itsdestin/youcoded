// A kill at EVERY file operation of a removed device leaving the set it was removed from (forgetRemovedSet), then pairing again. The Nth disk-changing operation under the device's folder
// throws the store's own InjectedCrash, and so does every later one until the device is stopped (a dead process does nothing more). After the restart the device must hold keys and device list of
// ONE state (never a new identity beside the old device list), and pairing it again must work.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InjectedCrash } from '../../src/main/mesh/store/fault-fs';
import { MeshKeyStore, insecureTestSealer } from '../../src/main/mesh/keystore';
import { JoinWorld, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { vi.restoreAllMocks(); await W?.close(); });
const WRITE = (f: unknown): boolean => (typeof f === 'string' ? /[wax+]/.test(f) : typeof f === 'number' ? (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT)) !== 0 : false);

async function scenario(killAt: number | null): Promise<{ ops: number; killed: boolean }> {
  W = await new JoinWorld().init();
  let armed = false; let ops = 0; let dead = false; let killed = false; let dir = '';
  const under = (p: unknown): boolean => typeof p === 'string' && dir !== '' && p.startsWith(dir);
  const tick = (what: string, p: unknown): void => {
    if (!under(p)) return;
    if (dead) throw new InjectedCrash(ops, `after-crash:${what}`);
    if (!armed) return;
    ops++;
    if (killAt !== null && ops === killAt) { dead = true; killed = true; throw new InjectedCrash(ops, what); }
  };
  const real = { open: fs.promises.open.bind(fs.promises), rename: fs.promises.rename.bind(fs.promises), rm: fs.promises.rm.bind(fs.promises) };
  vi.spyOn(fs.promises, 'open').mockImplementation(((p: never, flags: never, mode: never) => { if (WRITE(flags)) tick('open', p); return real.open(p, flags, mode); }) as never);
  vi.spyOn(fs.promises, 'rename').mockImplementation(((a: never, b: never) => { tick('rename', b); return real.rename(a, b); }) as never);
  vi.spyOn(fs.promises, 'rm').mockImplementation(((p: never, o: never) => { tick('rm', p); return real.rm(p, o); }) as never);
  for (const n of ['A', 'B', 'C']) await W.boot(n);
  await W.makeSet('A', 'B', 'C');
  dir = path.join(W.devs.get('C')!.dir, 'mesh');
  const oldId = W.deviceId('C'); const oldSet = await W.setIdOf('C');
  await W.get('A').removeDevice(oldId);
  await until(() => W.get('C').removedHere(), 'C knows', 30_000);
  armed = true;
  const done = W.get('C').forgetRemovedSet().then(() => 'done', (e: Error) => e.message);
  if (killAt === null) { await done; armed = false; return { ops, killed: false }; }
  await done;
  if (!killed) return { ops, killed: false };
  await W.stop('C').catch(() => undefined /* benign (a killed process): its own shutdown may fail on the dead file system */);
  dead = false; armed = false;
  const k = await new MeshKeyStore(dir, insecureTestSealer({ testMode: true })).load();
  const committed = !!k && k.setId === null; // the key file is the commit point
  await W.boot('C');
  const k2 = await W.get('C').keys.load();
  // ONE state: either still the old identity in the old set, or a new identity in no set with the old device list put away
  if (committed) {
    expect(k2?.setId).toBeNull();
    expect(W.deviceId('C')).not.toBe(oldId);
    expect(fs.existsSync(path.join(dir, 'roster.log'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'sets', oldSet, 'roster.log'))).toBe(true);
  } else {
    expect(W.deviceId('C')).toBe(oldId);
    expect(k2?.setId?.toString('hex')).toBe(oldSet);
    expect(fs.existsSync(path.join(dir, 'roster.log'))).toBe(true); // the old identity never loses its device list
  }
  // either way it can be paired again
  await W.pair('A', 'C');
  await W.settle(['A', 'B', 'C']);
  expect(W.deviceId('C')).not.toBe(oldId);
  expect(W.get('A').status().removedDevices).toContain(oldId);
  return { ops, killed: true };
}

describe('a kill at every file operation of leaving a set after removal', () => {
  it('every operation (calibrated, then each one killed in turn): one state after the restart, and it can be paired again', async () => {
    const total = (await scenario(null)).ops;
    expect(total).toBeGreaterThan(4);
    await W.close(); vi.restoreAllMocks();
    for (let k = 1; k <= total; k++) {
      const r = await scenario(k);
      expect(r.killed, `operation ${k} of ${total} was reached`).toBe(true);
      await W.close(); vi.restoreAllMocks();
    }
  }, 3_000_000);
});
