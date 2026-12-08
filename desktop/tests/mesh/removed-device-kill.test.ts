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

async function scenario(killAt: number | null): Promise<{ ops: number; killed: boolean; list: string[] }> {
  W = await new JoinWorld().init();
  let armed = false; let removalRmSeen = false; let ops = 0; let dead = false; let killed = false; let dir = ''; const list: string[] = [];
  const under = (p: unknown): boolean => typeof p === 'string' && dir !== '' && p.startsWith(dir);
  // WHY these writes are not counted (found by logging every counted operation over 25 runs: one calibration counted 13 operations, all the others 11): the relay may hand this device the signed statement that it was
  // removed at any moment, and the device then saves removal.json (temp file, then rename) in the background. Whether that save lands inside the window depends on the relay's timing, not on leaving the set, and it is
  // dropped again by the leave itself (the `rm removal.json` below IS counted). A save that starts after the leave began is now refused by the service (removal-statement-ignored-leaving).
  const isStatementSave = (what: string, p: unknown, from: unknown): boolean => {
    const f = path.relative(dir, String(p)); const src = typeof from === 'string' ? path.relative(dir, from) : '';
    if (what === 'open') return /^removal\.json\.tmp\.\d+\.\d+$/.test(f);
    if (what === 'rename') return f === 'removal.json' && /^removal\.json\.tmp\.\d+\.\d+$/.test(src);
    // a save that was already under way when the leave began takes its own file away again once it finishes (service takeRemovalStatement): only the FIRST removal of removal.json is a step of the leave
    if (what === 'rm' && f === 'removal.json') { if (removalRmSeen) return true; removalRmSeen = true; }
    return false;
  };
  const tick = (what: string, p: unknown, from?: unknown): void => {
    if (!under(p)) return;
    if (dead) throw new InjectedCrash(ops, `after-crash:${what}`);
    if (!armed || isStatementSave(what, p, from)) return;
    ops++;
    // WHY: names only (kind + file basename, never contents), so a count that differs from the pinned one shows WHICH operation is extra
    list.push(`${what}:${path.basename(String(p))}`);
    if (killAt !== null && ops === killAt) { dead = true; killed = true; throw new InjectedCrash(ops, what); }
  };
  const real = { open: fs.promises.open.bind(fs.promises), rename: fs.promises.rename.bind(fs.promises), rm: fs.promises.rm.bind(fs.promises) };
  vi.spyOn(fs.promises, 'open').mockImplementation(((p: never, flags: never, mode: never) => { if (WRITE(flags)) tick('open', p); return real.open(p, flags, mode); }) as never);
  vi.spyOn(fs.promises, 'rename').mockImplementation(((a: never, b: never) => { tick('rename', b, a); return real.rename(a, b); }) as never);
  vi.spyOn(fs.promises, 'rm').mockImplementation(((p: never, o: never) => { tick('rm', p); return real.rm(p, o); }) as never);
  for (const n of ['A', 'B', 'C']) await W.boot(n);
  await W.makeSet('A', 'B', 'C');
  dir = path.join(W.devs.get('C')!.dir, 'mesh');
  const oldId = W.deviceId('C'); const oldSet = await W.setIdOf('C');
  await W.get('A').removeDevice(oldId);
  await until(() => W.get('C').removedHere(), 'C knows', 30_000);
  armed = true;
  const done = W.get('C').forgetRemovedSet().then(() => 'done', (e: Error) => e.message);
  if (killAt === null) { await done; armed = false; return { ops, killed: false, list }; }
  await done;
  if (!killed) return { ops, killed: false, list };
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
  return { ops, killed: true, list };
}

describe('a kill at every file operation of leaving a set after removal', () => {
  // The operations that leaving MUST do, by kind and file (names only). Any OTHER operation seen in any run fails the test and prints the ordered list: a write into the folder that leaving does not account for is the fault this test exists to catch.
  const extras = (list: string[]): string[] => list.filter((o) => !REQUIRED.some((r) => r.test(o)));
  const REQUIRED = [/^open:old-identity\.json\.tmp\./, /^rename:old-identity\.json$/, /^open:keys\.bin\.tmp\./, /^rename:keys\.bin$/, /^rename:roster\.log$/, /^rm:link-state\.bin$/, /^rm:relay-sync\.json$/, /^rm:removal\.json$/, /^rm:reissue-removals\.json$/, /^rm:moves\.json$/, /^rm:base-set-id$/];
  it('every operation (observed, then each one killed in turn): one state after the restart, and it can be paired again', async () => {
    const cal = await scenario(null); const total = cal.ops;
    // WHY the operations are pinned by name instead of a count (it was 12 once in a full run, and 11 in 30 re-runs alone): an unexpected operation now fails with the ordered list, so the next time it names the extra one. The sweep kills at every operation
    // that the calibration run actually saw. A run that does fewer operations than the kill point is only accepted when it still did every required one (it ended before the kill point, nothing more).
    for (const need of REQUIRED) expect(cal.list.some((o) => need.test(o)), `required operation ${need} missing; seen: ${cal.list.join(' | ')}`).toBe(true);
    expect(extras(cal.list), `operations leaving does not account for; seen in order: ${cal.list.join(' | ')}`).toEqual([]);
    await W.close(); vi.restoreAllMocks();
    for (let k = 1; k <= total; k++) {
      const r = await scenario(k);
      expect(extras(r.list), `kill point ${k}: operations leaving does not account for; seen in order: ${r.list.join(' | ')}`).toEqual([]);
      if (!r.killed) {
        for (const need of REQUIRED) expect(r.list.some((o) => need.test(o)), `the run for kill point ${k} ended early (${r.ops} operations) without ${need}; seen: ${r.list.join(' | ')}`).toBe(true);
        expect(r.ops, `kill point ${k} was not reached; seen: ${r.list.join(' | ')}`).toBeLessThan(k);
      }
      await W.close(); vi.restoreAllMocks();
    }
  }, 3_000_000);
});
