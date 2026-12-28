// A kill at EVERY disk-changing file operation of a join, for the joining device and for a companion (security review finding 6; the step-level matrix is in join-sets.test.ts).
// The kill is injected at the file-system layer: every file open for writing, rename and remove under the victim's folder counts as one operation; the Nth throws the store's own
// InjectedCrash and EVERY later one does too until the victim is stopped (a dead process does nothing more). Then the victim restarts on the files the kill left and must be in ONE set,
// end merged (or, when the kill came before the note was saved, be able to merge again), and every device must converge.
import { Existing } from '../../src/main/mesh/crypto/pairing';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InjectedCrash } from './support/store/fault-fs';
import { MeshKeyStore, insecureTestSealer } from '../../src/main/mesh/keystore';
import { parseEntry } from '../../src/main/mesh/crypto/roster';
import { JoinWorld, sameRoster, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { vi.restoreAllMocks(); await W?.close(); });

// DIAGNOSTIC (scratch only, not to be joined): why did the host answer 'closed'?
const why: string[] = [];
vi.mock('../../src/main/mesh/crypto/errors', async (orig) => {
  const m = await orig<typeof import('../../src/main/mesh/crypto/errors')>();
  const Seen = new Proxy(m.MeshCryptoError, { construct(t, a) { const e = Reflect.construct(t, a) as Error; why.push(`${e.message} @ ${(new Error().stack ?? '').split('\n').slice(2, 6).map((l) => l.trim().replace(/.*[\\/]src[\\/]/, '')).join(' < ')}`); return e; } });
  return { ...m, MeshCryptoError: Seen };
});
for (const name of ['onMessage', 'decide'] as const) {
  const real = Existing.prototype[name] as (this: Existing, ...a: unknown[]) => Buffer[];
  (Existing.prototype as unknown as Record<string, unknown>)[name] = function (this: Existing, ...a: unknown[]): Buffer[] {
    const out = real.apply(this, a);
    for (const o of out) if (o.toString('latin1').includes('closed')) why.push(`host answered closed from ${name}; events=${this.events.join(',')}; now=${Date.now()}`);
    return out;
  };
}

type Role = 'joiner' | 'companion';
const WRITE_FLAGS = (f: unknown): boolean => (typeof f === 'string' ? /[wax+]/.test(f) : typeof f === 'number' ? (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT)) !== 0 : false);

/** Run one join with a kill at operation `killAt` (null: count only). Returns how many operations the switch made on the victim. */
async function scenario(role: Role, killAt: number): Promise<{ killed: boolean }> {
  W = await new JoinWorld().init();
  let atKill = ''; why.length = 0;
  let armed = false; let ended = false; let ops = 0; let dead = false; let killed = false;
  let victimDir = '';
  const under = (p: unknown): boolean => typeof p === 'string' && victimDir !== '' && p.startsWith(victimDir);
  const tick = (what: string, p: unknown): void => {
    if (!under(p)) return;
    if (dead) throw new InjectedCrash(ops, `after-crash:${what}`);
    if (!armed || ended) return;
    ops++;
    if (killAt !== null && ops === killAt) { atKill = `${what} ${String(p).slice(victimDir.length)}`; dead = true; killed = true; throw new InjectedCrash(ops, what); }
  };
  const real = { open: fs.promises.open.bind(fs.promises), rename: fs.promises.rename.bind(fs.promises), rm: fs.promises.rm.bind(fs.promises) };
  vi.spyOn(fs.promises, 'open').mockImplementation(((p: never, flags: never, mode: never) => { if (WRITE_FLAGS(flags)) tick('open', p); return real.open(p, flags, mode); }) as never);
  vi.spyOn(fs.promises, 'rename').mockImplementation(((a: never, b: never) => { tick('rename', b); return real.rename(a, b); }) as never);
  vi.spyOn(fs.promises, 'rm').mockImplementation(((p: never, o: never) => { tick('rm', p); return real.rm(p, o); }) as never);
  await W.boot('A'); await W.makeSet('A');
  await W.boot('B'); await W.boot('C');
  await W.makeSet('B', 'C');
  const victim = role === 'joiner' ? 'B' : 'C';
  victimDir = path.join(W.devs.get(victim)!.dir, 'mesh');
  const aSet = await W.setIdOf('A'); const bSet = await W.setIdOf('B');
  // the window: everything from the code being typed until the victim is in the new set
  armed = true;
  const joined = W.pair('A', 'B', { waitDone: false }).catch(() => undefined);
  // WHY connected too: the new set id shows as soon as the first save lands; the window must stay open until the victim is running on it, after every save of the move
  await until(async () => killed || ((await W.setIdOf(victim)) === aSet && W.get(victim).status().relay === 'ready'), 'the kill point, or merged and connected', 90_000);
  ended = true;
  await joined;
  if (!killed) return { killed: false };
  await W.stop(victim).catch(() => undefined /* benign (a killed process): its own shutdown may fail on the dead file system */);
  // what the kill left on disk, read the way a restart reads it: the move is decided once the note (or the new set) is saved
  const onDisk = await new MeshKeyStore(victimDir, insecureTestSealer({ testMode: true })).load();
  // being in the new group is one save with having left the old one (and, for a follower, with who brought it there): never one without the other
  if (onDisk?.setId?.toString('hex') === aSet) {
    expect(onDisk.past, `operation ${killAt}: in the new group, the old one is recorded as left`).toContain(bSet);
    expect(onDisk.roster.some((e) => parseEntry(e).kind === 'moved'), `operation ${killAt}: in the new group, the old list is gone`).toBe(false);
    if (role === 'companion') expect(onDisk.joined?.by, `operation ${killAt}: in the new group, who brought it there is known`).toBe(W.deviceId('B'));
  }
  const decided = !!onDisk && (onDisk.setId?.toString('hex') === aSet || onDisk.roster.some((e) => parseEntry(e).kind === 'moved'));
  dead = false; ended = true; // the restarted process is alive again
  await W.boot(victim, { joinCrash: undefined });
  const k = await W.get(victim).keys.load();
  const rosterSet = W.get(victim).roster.verified?.setId.toString('hex');
  expect(k?.setId?.toString('hex')).toBe(rosterSet); // keys and roster are of ONE set after every kill
  if (!decided && role === 'joiner') {
    expect(await W.setIdOf(victim)).not.toBe(aSet);
    why.push('--- joining again ---');
    console.log('DIAG redo kill=' + killAt + ' at ' + atKill + ' hostHasB=' + W.get('A').status().activeDevices.includes(W.deviceId('B')) + ' B=' + W.deviceId('B').slice(0, 8) + ' Bset=' + (await W.setIdOf('B')).slice(0, 8) + ' Aset=' + aSet.slice(0, 8));
    try { await W.pair('A', 'B'); } // the join can simply be done again
    catch (e) { console.log(`DIAG ${role} kill=${killAt} at ${atKill}\n  ${(e as Error).message}\n  ${why.join('\n  ')}\n  host events now: ${W.get('A').pairingState().events.join(',')}\n  ${W.logs.filter((l) => /pair|join|meeting|closed|refus/i.test(l)).slice(-30).join('\n  ')}`); throw e; }
  }
  await until(async () => (await W.setIdOf(victim)) === aSet, `${victim} merged after the restart`, 90_000);
  await W.settle(['A', 'B', 'C'], 90_000);
  await sameRoster(W, ['A', 'B', 'C']);
  await W.note(victim, 'after the kill'); await W.allHeard(['A', 'B', 'C'], { [victim]: 'after the kill' }, 60_000);
  return { killed: true };
}

describe('a kill at every file operation of a join', () => {
  for (const role of ['joiner', 'companion'] as const) {
    it(`${role}: each operation from typing the code to being merged, killed in turn, ends in one set and converges`, async () => {
      let k = 1;
      // (background saves make the count differ a little from run to run; the loop ends at the first run that finishes before reaching its kill point)
      for (; k < 200; k++) {
        const r = await scenario(role, k);
        await W.close();
        vi.restoreAllMocks();
        if (!r.killed) break;
      }
      expect(k, 'kill points tried').toBeGreaterThan(3);
      expect(k).toBeLessThan(200);
    }, 3_000_000);
  }
});
