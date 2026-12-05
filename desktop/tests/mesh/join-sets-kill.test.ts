// A kill at EVERY disk-changing file operation of a join, for the joining device and for a companion (security review finding 6; the step-level matrix is in join-sets.test.ts).
// The kill is injected at the file-system layer: every file open for writing, rename and remove under the victim's folder counts as one operation from the first step of
// the switch to its last; the Nth throws the store's own InjectedCrash and EVERY later one does too until the victim is stopped (a dead process does nothing more). Then the victim
// restarts on the files the kill left and must be in ONE set, end merged (or, when the kill came before the merge was decided, be able to merge again), and every device must converge.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InjectedCrash } from '../../src/main/mesh/store/fault-fs';
import { MeshKeyStore, insecureTestSealer } from '../../src/main/mesh/keystore';
import type { SwitchStep } from '../../src/main/mesh/join-sets';
import { JoinWorld, sameRoster, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { vi.restoreAllMocks(); await W?.close(); });

type Role = 'joiner' | 'companion';
const WRITE_FLAGS = (f: unknown): boolean => (typeof f === 'string' ? /[wax+]/.test(f) : typeof f === 'number' ? (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT)) !== 0 : false);

/** Run one join with a kill at operation `killAt` (null: count only). Returns how many operations the switch made on the victim. */
async function scenario(role: Role, killAt: number | null): Promise<{ ops: number; killed: boolean }> {
  W = await new JoinWorld().init();
  let armed = false; let ended = false; let ops = 0; let dead = false; let killed = false;
  let victimDir = '';
  const under = (p: unknown): boolean => typeof p === 'string' && victimDir !== '' && p.startsWith(victimDir);
  // WHY these writes are not counted (found by logging every durable write and every call into Link.persist during the window): `Link.persist` saves `link-state.bin` and then the frame counter into `keys.bin`
  // (temp file, then rename). It is called when a batch of frames arrives from the relay (link.ts syncOnce) and by a REAL one-second timer after live frames (scheduleLiveSave), so how many times it runs inside the
  // window depends on background traffic and on how slowly the machine runs: 3 times in a quiet run (37 writes), 5 in a calibration that took longer (41). They are not steps of the switch. Counting them made
  // the crash points move between runs. Every other write is the switch's own and is counted, so the same crash points are hit every run. Writes after the kill still fail (checked before this).
  const isLinkPersist = (what: string, p: unknown, from: unknown): boolean => {
    const f = path.relative(victimDir, String(p)); const src = typeof from === 'string' ? path.relative(victimDir, from) : '';
    if (what === 'open') return /^(link-state|keys)\.bin\.tmp\.\d+\.\d+$/.test(f);
    if (what === 'rename') return (f === 'link-state.bin' || f === 'keys.bin') && /^(link-state|keys)\.bin\.tmp\.\d+\.\d+$/.test(src);
    return false;
  };
  const tick = (what: string, p: unknown, from?: unknown): void => {
    if (!under(p)) return;
    if (dead) throw new InjectedCrash(ops, `after-crash:${what}`);
    if (!armed || ended || isLinkPersist(what, p, from)) return;
    ops++;
    if (killAt !== null && ops === killAt) { dead = true; killed = true; throw new InjectedCrash(ops, what); }
  };
  const real = { open: fs.promises.open.bind(fs.promises), rename: fs.promises.rename.bind(fs.promises), rm: fs.promises.rm.bind(fs.promises) };
  vi.spyOn(fs.promises, 'open').mockImplementation(((p: never, flags: never, mode: never) => { if (WRITE_FLAGS(flags)) tick('open', p); return real.open(p, flags, mode); }) as never);
  vi.spyOn(fs.promises, 'rename').mockImplementation(((a: never, b: never) => { tick('rename', b, a); return real.rename(a, b); }) as never);
  vi.spyOn(fs.promises, 'rm').mockImplementation(((p: never, o: never) => { tick('rm', p); return real.rm(p, o); }) as never);
  // the switch window: from its first step to the last one
  const hook = (s: SwitchStep): void => { if (s === 'feed-base') armed = true; if (s === 'roster-in-place') setImmediate(() => { ended = true; }); };
  await W.boot('A'); await W.makeSet('A');
  await W.boot('B', role === 'joiner' ? { joinCrash: hook } : {}); await W.boot('C', role === 'companion' ? { joinCrash: hook } : {});
  await W.makeSet('B', 'C');
  const victim = role === 'joiner' ? 'B' : 'C';
  victimDir = path.join(W.devs.get(victim)!.dir, 'mesh');
  const aSet = await W.setIdOf('A');
  const joined = W.pair('A', 'B', { waitDone: false }).catch(() => undefined);
  if (killAt === null) {
    await until(() => ended, 'the switch finished', 90_000);
    await joined;
    return { ops, killed: false };
  }
  await until(() => killed || ended, 'the kill point', 90_000);
  await joined;
  if (!killed) return { ops, killed: false };
  await W.stop(victim).catch(() => undefined /* benign (a killed process): its own shutdown may fail on the dead file system */);
  // what the kill left on disk, read the way a restart reads it
  const onDisk = await new MeshKeyStore(victimDir, insecureTestSealer({ testMode: true })).load();
  const decided = !!onDisk && (onDisk.setId?.toString('hex') === aSet || fs.existsSync(path.join(victimDir, 'next', 'keys.bin')));
  dead = false; ended = true; // the restarted process is alive again
  await W.boot(victim, { joinCrash: undefined });
  const k = await W.get(victim).keys.load();
  const rosterSet = W.get(victim).roster.verified?.setId.toString('hex');
  expect(k?.setId?.toString('hex')).toBe(rosterSet); // keys and roster are of ONE set after every kill
  if (decided || role === 'companion') {
    await until(async () => (await W.setIdOf(victim)) === aSet, `${victim} merged after the restart`, 90_000);
  } else {
    expect(await W.setIdOf(victim)).not.toBe(aSet);
    expect(fs.existsSync(path.join(victimDir, 'next'))).toBe(false);
    await W.pair('A', 'B'); // the join can simply be done again
    await until(async () => (await W.setIdOf('C')) === aSet, 'C follows the second try', 90_000);
  }
  await W.settle(['A', 'B', 'C'], 90_000);
  await sameRoster(W, ['A', 'B', 'C']);
  await W.note(victim, 'after the kill'); await W.allHeard(['A', 'B', 'C'], { [victim]: 'after the kill' }, 60_000);
  return { ops, killed: true };
}

describe('a kill at every file operation of a join', () => {
  for (const role of ['joiner', 'companion'] as const) {
    it(`${role}: every operation of the switch (calibrated, then each one killed in turn) ends in one set and converges`, async () => {
      const total = (await scenario(role, null)).ops;
      expect(total).toBeGreaterThan(10); // the window really covers the prepare, the commit and the move into place
      await W.close();
      vi.restoreAllMocks();
      for (let k = 1; k <= total; k++) {
        const r = await scenario(role, k);
        // every calibrated operation is reached on every run: the count above is the switch's own writes only, which do not depend on background traffic
        expect(r.killed, `operation ${k} of ${total} was not reached (the run made ${r.ops})`).toBe(true);
        await W.close();
        vi.restoreAllMocks();
      }
    }, 3_000_000);
  }
});
