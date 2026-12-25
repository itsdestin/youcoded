// A kill at every file operation of the computer that is removing another one. After its restart: either the removal never happened on it (the other device is still listed, and it can be removed again),
// or it is written and every device, the removed one included, learns it. A removed device is never left in between.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InjectedCrash } from './support/store/fault-fs';
import { JoinWorld, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { vi.restoreAllMocks(); await W?.close(); });
const WRITE = (f: unknown): boolean => (typeof f === 'string' ? /[wax+]/.test(f) : typeof f === 'number' ? (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT)) !== 0 : false);

async function scenario(killAt: number | null): Promise<{ ops: number; written: boolean; list: string[] }> {
  W = await new JoinWorld().init();
  let armed = false; let ops = 0; let dead = false; let dir = ''; const list: string[] = [];
  const tick = (what: string, p: unknown): void => {
    if (typeof p !== 'string' || dir === '' || !p.startsWith(dir)) return;
    if (dead) throw new InjectedCrash(ops, `after-crash:${what}`);
    if (!armed) return;
    ops++; list.push(`${what}:${path.basename(p)}`);
    if (killAt !== null && ops === killAt) { dead = true; throw new InjectedCrash(ops, what); }
  };
  const real = { open: fs.promises.open.bind(fs.promises), rename: fs.promises.rename.bind(fs.promises), rm: fs.promises.rm.bind(fs.promises) };
  vi.spyOn(fs.promises, 'open').mockImplementation(((p: never, flags: never, mode: never) => { if (WRITE(flags)) tick('open', p); return real.open(p, flags, mode); }) as never);
  vi.spyOn(fs.promises, 'rename').mockImplementation(((a: never, b: never) => { tick('rename', b); return real.rename(a, b); }) as never);
  vi.spyOn(fs.promises, 'rm').mockImplementation(((p: never, o: never) => { tick('rm', p); return real.rm(p, o); }) as never);
  for (const n of ['A', 'B', 'C']) await W.boot(n);
  await W.makeSet('A', 'B', 'C');
  dir = path.join(W.devs.get('A')!.dir, 'mesh');
  const gone = W.deviceId('C');
  armed = true;
  await W.get('A').removeDevice(gone).catch(() => undefined /* benign: the kill */);
  armed = false;
  if (killAt !== null) {
    await W.stop('A').catch(() => undefined /* benign (a killed process): its shutdown may fail on the dead file system */);
    dead = false;
    await W.boot('A');
  }
  const written = W.get('A').status().removedDevices.includes(gone);
  if (!written) {
    // nothing happened: the device is still listed, and removing it again works
    expect(W.get('C').removedHere()).toBe(false);
    await W.get('A').removeDevice(gone);
  }
  await until(() => W.get('C').removedHere(), `C learns it was removed (kill at ${killAt}: ${list.at(-1)})`, 60_000);
  await until(() => W.get('B').status().removedDevices.includes(gone), `B learns C was removed (kill at ${killAt}: ${list.at(-1)})`, 60_000);
  return { ops, written, list };
}

describe('the computer removing another one is killed half-way', () => {
  it('after its restart the removal is either not made, or finished: every device learns it', async () => {
    const total = (await scenario(null)).ops;
    expect(total).toBeGreaterThan(3);
    await W.close(); vi.restoreAllMocks();
    let written = 0;
    for (let k = 1; k <= total; k++) { if ((await scenario(k)).written) written++; await W.close(); vi.restoreAllMocks(); }
    expect(written).toBeGreaterThan(0);
  }, 600_000);
});
