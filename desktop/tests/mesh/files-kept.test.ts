// A project change reaches a device that was asleep when it was made (files/keep.ts), through the real services: the laptop edits, is closed,
// and the desktop, opened later, has the change. One stored change at a time, a note alone when it cannot be stored, and nothing else waits for it.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SyncSpace } from '../../src/main/sync-spaces/types';
import type { MeshProject } from '../../src/main/mesh/files/project';
import { HoldRefused } from '../../src/main/mesh/link';
import { KEEP_MAX_BYTES, KEPT_FOR_MS, keepGapMs, keepQuietMs } from '../../src/main/mesh/files/keep';
import { serviceWorld, type SDev } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const G = 'project:p1';

async function world(names: string[], extra: Record<string, Parameters<ReturnType<typeof serviceWorld>['boot']>[1]> = {}) {
  W = serviceWorld(names, { files: true });
  const D: Record<string, SDev> = {}; const S: Record<string, SyncSpace> = {}; const P: Record<string, MeshProject> = {};
  for (const n of names) D[n] = await W.boot(n, extra[n]);
  await D[names[0]].svc.createSet();
  for (const n of names.slice(1)) await W.pair(names[0], n);
  await W.until(() => names.every((n) => D[n].svc.status().rosterCount >= names.length + 1), 'all know all', 120_000);
  for (const n of names) {
    const root = path.join(tmp(`kept-${n}-`), 'work'); fs.mkdirSync(root, { recursive: true });
    S[n] = { id: G, kind: 'project', root }; P[n] = await D[n].svc.registerProject(S[n], 'p1');
  }
  const file = (n: string, f: string): string => path.join(S[n].root, f);
  const read = (n: string, f: string): string | null => (fs.existsSync(file(n, f)) ? fs.readFileSync(file(n, f), 'utf8') : null);
  const write = (n: string, f: string, text: string | Buffer): void => fs.writeFileSync(file(n, f), text);
  const round = async (...who: string[]): Promise<void> => { for (const n of who) await P[n].pump(); await W.elapse(1_000, 500); };
  const stored = (): number => W.hub.groups.get(G)?.length ?? 0;
  const sleep = (n: string): void => D[n].carrier.setOnline(false);
  const wake = (n: string): void => D[n].carrier.setOnline(true);
  // a shared starting point every device holds
  write(names[0], 'a.txt', 'start\n');
  await W.until(async () => { await round(...names); return names.every((n) => read(n, 'a.txt') === 'start\n'); }, 'the start reaches everyone', 120_000);
  for (let i = 0; i < 3; i++) await round(...names);
  /** The newest version on `n` is the one stored (a note of it included). */
  const isStored = async (n: string): Promise<boolean> => (P[n] as unknown as { state: { kept?: { head: string } } }).state.kept?.head === (await P[n].head());
  return { D, S, P, file, read, write, round, stored, sleep, wake, isStored };
}
/** Run rounds on `n` until the server holds something (or nothing) for the project. */
const storedBy = async (t: Awaited<ReturnType<typeof world>>, n: string, when: () => boolean | Promise<boolean>, what: string): Promise<void> => { await W.until(async () => { await t.round(n); return when(); }, what, 120_000); };

describe('a change reaches a device that was asleep', () => {
  it('laptop edited, laptop closed, desktop opened: the desktop has it, and nothing is left at the server', async () => {
    const t = await world(['A', 'B']);
    t.sleep('B');
    t.write('A', 'a.txt', 'edited on the laptop\n');
    const at = await t.P.A.head();
    await storedBy(t, 'A', async () => (await t.P.A.head()) !== at && (await t.isStored('A')) && t.stored() === 2, 'the change and its note are stored');
    t.sleep('A'); t.wake('B');
    await W.until(async () => { await t.round('B'); return t.read('B', 'a.txt') === 'edited on the laptop\n'; }, 'the desktop has it', 120_000);
    // (the real server also lets it go when the reader confirms it; here the writer removes it once it hears)
    t.wake('A');
    await storedBy(t, 'A', () => t.stored() === 0, 'nothing is left at the server');
    expect(await t.P.B.newerElsewhere()).toEqual([]);
    await vi.waitFor(() => expect(t.D.A.svc.quitPort().filesLeft!()).toBe(false), { timeout: 120_000, interval: 200 });
  }, 400_000);

  it('the desktop was closed, not asleep: it gets the change at its next start', async () => {
    const t = await world(['A', 'B']);
    await W.stop('B');
    t.write('A', 'a.txt', 'edited while the other app was closed\n');
    await storedBy(t, 'A', () => t.stored() >= 2, 'stored');
    t.sleep('A');
    const B = await W.boot('B');
    await W.elapse(30_000, 500);   // the connection is up and has read all it was following before the project is taken up
    const pb = await B.svc.registerProject(t.S.B, 'p1');
    await W.until(async () => { await pb.pump(); return t.read('B', 'a.txt') === 'edited while the other app was closed\n'; }, 'the change is applied after the start', 120_000, 500);
  }, 400_000);

  it('the quiet time is 15 s for small changes and grows to a minute near the cap', () => {
    const MB = 1024 * 1024;
    expect([0, 2 * MB].map(keepQuietMs)).toEqual([15_000, 15_000]);
    expect(Math.round(keepQuietMs(3 * MB) / 1000)).toBe(24);
    expect(keepQuietMs(KEEP_MAX_BYTES)).toBe(60_000);
  });

  it('saving again and again leaves one stored change, the newest', async () => {
    const t = await world(['A', 'B']);
    t.sleep('B');
    let before = await t.P.A.head();
    for (let i = 1; i <= 3; i++) {
      t.write('A', 'a.txt', `save ${i}\n`);
      await W.elapse(keepGapMs(10_000), 30_000);
      await storedBy(t, 'A', async () => (await t.P.A.head()) !== before && (await t.isStored('A')) && t.stored() === 2, `save ${i} is the only one stored`);
      before = await t.P.A.head();
    }
    t.sleep('A'); t.wake('B');
    await W.until(async () => { await t.round('B'); return t.read('B', 'a.txt') === 'save 3\n'; }, 'the newest arrives', 120_000);
    expect(t.P.B.stats.imports).toBe(2);
  }, 400_000);

  it('a save too soon after the last one is noted at once, and quitting stores it', async () => {
    const t = await world(['A', 'B']);
    t.sleep('B');
    t.write('A', 'a.txt', 'first\n');
    const at = await t.P.A.head();
    await storedBy(t, 'A', async () => (await t.P.A.head()) !== at && t.stored() === 2, 'first stored');
    t.write('A', 'a.txt', 'second\n');
    await storedBy(t, 'A', () => t.stored() === 3, 'only a note so far');
    t.D.A.svc.quitPort().poke();
    await W.until(() => t.stored() === 2, 'the quit wait stored the second', 60_000);
    // (the folder watcher runs on real time, so what quitting waits for ends on real time too)
    await vi.waitFor(() => expect(t.D.A.svc.quitPort().waiting()).toBe(0), { timeout: 120_000, interval: 200 });
    t.sleep('A'); t.wake('B');
    await W.until(async () => { await t.round('B'); return t.read('B', 'a.txt') === 'second\n'; }, 'the second arrives', 120_000);
  }, 400_000);

  it('a save inside the wait is stored as soon as the project has been quiet', async () => {
    const t = await world(['A', 'B']);
    t.sleep('B');
    const start = await t.P.A.head();
    t.write('A', 'a.txt', 'first\n');
    await storedBy(t, 'A', async () => (await t.P.A.head()) !== start && t.stored() === 2, 'first stored');
    // held for the one that is off: the project reads "Synced" and its box names that device
    await vi.waitFor(() => expect(t.D.A.svc.stillMissingProjects()).toEqual([{ folder: expect.any(String), devices: ['B'] }]), { timeout: 60_000, interval: 200 });
    expect(t.D.A.svc.waitingProjects()).toEqual([]);
    // the server lets a stored change go after 30 days, so one that old is not counted on
    const kept = (t.P.A as unknown as { state: { kept: { at: number } } }).state.kept;
    const at = kept.at;
    kept.at -= KEPT_FOR_MS; await (t.P.A as unknown as { noteBehind(h: string | null): Promise<void> }).noteBehind(await t.P.A.head());
    expect(t.P.A.missingIt).toEqual([]);
    expect(t.P.A.behind).toHaveLength(1);
    kept.at = at;
    const first = await t.P.A.head();
    t.write('A', 'a.txt', 'second\n');
    await storedBy(t, 'A', async () => (await t.P.A.head()) !== first && t.stored() === 3, 'only a note so far');
    await W.elapse(keepQuietMs(0), 5_000);
    await storedBy(t, 'A', async () => (await t.isStored('A')) && t.stored() === 2, 'quiet: stored long before the wait is over');
    t.sleep('A'); t.wake('B');
    await W.until(async () => { await t.round('B'); return t.read('B', 'a.txt') === 'second\n'; }, 'the second arrives', 120_000);
  }, 400_000);

  it('a computer going to sleep stores what was still waiting', async () => {
    let sleeping: () => void = () => undefined;
    const t = await world(['A', 'B'], { A: { sleepEvents: (cb) => { sleeping = cb; return () => undefined; } } });
    t.sleep('B');
    const start = await t.P.A.head();
    t.write('A', 'a.txt', 'first\n');
    await storedBy(t, 'A', async () => (await t.P.A.head()) !== start && t.stored() === 2, 'first stored');
    const first = await t.P.A.head();
    t.write('A', 'a.txt', 'second\n');
    await storedBy(t, 'A', async () => (await t.P.A.head()) !== first && t.stored() === 3, 'only a note so far');
    sleeping();
    await W.until(async () => (await t.isStored('A')) && t.stored() === 2, 'stored on the way to sleep', 60_000);
  }, 400_000);

  it('a change too big to store: only the note goes, the other device says so, and it arrives when both are on', async () => {
    const t = await world(['A', 'B']);
    t.sleep('B');
    const each = 9 * 1024 * 1024;
    for (let i = 0; i < Math.ceil(KEEP_MAX_BYTES / each) + 1; i++) t.write('A', `big${i}.bin`, randomBytes(each));
    await storedBy(t, 'A', () => t.stored() === 1, 'the note alone');
    expect(t.D.A.svc.quitPort().filesLeft!(), 'quitting now would leave the files behind').toBe(true);
    // the change is on this device only: "Waiting"
    await vi.waitFor(() => expect(t.D.A.svc.waitingProjects()).toHaveLength(1), { timeout: 60_000, interval: 200 });
    expect(t.D.A.svc.stillMissingProjects()).toEqual([]);
    t.sleep('A'); t.wake('B');
    await W.until(async () => { await t.round('B'); return (await t.P.B.newerElsewhere()).length === 1; }, 'the desktop knows something newer exists', 120_000);
    expect(t.read('B', 'big0.bin')).toBeNull();
    expect(await t.D.B.svc.newerFilesElsewhere(t.S.B.root)).toEqual(['A']);
    expect((await t.P.B.status()).attention.map((a) => a.reason)).toContain('newer-files-elsewhere');
    t.wake('A');
    // WHY "keeps moving" and no time limit: how fast 36 MB crosses here depends on the test machine (answers to pieces wait on real timers, the pace is measured on the pretend clock, so a fast machine crawls at one small piece a second)
    let most = 0; let still = 0;
    await W.until(async () => {
      await t.round('A', 'B');
      const have = [...(t.P.A as unknown as { out: Map<string, { have: Set<number> }> }).out.values()][0]?.have.size ?? 0;
      if (have > most) { most = have; still = 0; } else if (++still > 300) throw new Error(`the live copy stopped moving after ${most} parts`);
      return fs.existsSync(t.file('B', 'big3.bin'));
    }, 'the live copy', 6_000_000, 1_000);
    expect(await t.P.B.newerElsewhere()).toEqual([]);
  }, 900_000);

  it('a growing 100 MB file, and a server that will not take project changes, never stop anything else being sent', async () => {
    const t = await world(['A', 'B']);
    t.sleep('B');
    W.hub.refuseHold = (_dev, group) => (group === G ? new HoldRefused('files') : null);
    const fd = fs.openSync(t.file('A', 'growing.bin'), 'w');
    try { for (let i = 0; i < 4; i++) { fs.writeSync(fd, randomBytes(25 * 1024 * 1024)); await t.round('A'); } } finally { fs.closeSync(fd); }
    t.write('A', 'a.txt', 'small edit beside it\n');
    for (let i = 0; i < 4; i++) await t.round('A');
    expect(t.stored()).toBe(0);
    await vi.waitFor(() => expect(t.D.A.svc.quitPort().filesLeft!()).toBe(true), { timeout: 60_000, interval: 200 });
    // another stored message of the same device still gets through
    const before = W.hub.stored.length;
    await t.D.A.svc.link!.sendDurable({ group: 'roster', kind: 'note', body: 'still sending' });
    expect(W.hub.stored.length).toBe(before + 1);
    expect(t.D.A.svc.link!.outboxBlocked()).toEqual([]);
  }, 600_000);

  it('the server out of reach while the home network is fine: the stored change waits alone, every other message still goes', async () => {
    const t = await world(['A', 'B']);
    const hold = t.D.A.carrier.hold.bind(t.D.A.carrier);
    let out = true;
    t.D.A.carrier.hold = async (...a: Parameters<typeof hold>) => { if (out && a[5]) throw new Error('offline'); return hold(...a); };
    t.sleep('B');
    const at = await t.P.A.head();
    t.write('A', 'a.txt', 'while the internet is out\n');
    await storedBy(t, 'A', async () => (await t.P.A.head()) !== at && (t.P.A as unknown as { keeping: { busy: boolean } }).keeping.busy, 'the change is on its way to the server');
    const before = W.hub.stored.length;
    await W.during(t.D.A.svc.link!.sendDurable({ group: 'roster', kind: 'note', body: 'another message' }), 'another message goes', 60_000);
    expect(W.hub.stored.length).toBe(before + 1);
    expect(t.stored()).toBe(0);
    out = false;
    await W.until(() => t.stored() === 2, 'the change is stored once the server is back', 120_000, 1_000);
  }, 400_000);

  it('with "Enable cloud caching?" off nothing is stored', async () => {
    const t = await world(['A', 'B']);
    await t.D.A.svc.setCloudCaching(false);
    await W.elapse(5_000, 1_000);
    t.sleep('B');
    t.write('A', 'a.txt', 'not stored\n');
    for (let i = 0; i < 5; i++) await t.round('A');
    expect(t.stored()).toBe(0);
  }, 400_000);

  it('three devices: one stored copy serves both that are asleep, and it goes when both have it', async () => {
    const t = await world(['A', 'B', 'C']);
    t.sleep('B'); t.sleep('C');
    t.write('A', 'a.txt', 'for both\n');
    await storedBy(t, 'A', () => t.stored() === 2, 'one copy');
    t.sleep('A'); t.wake('B');
    await W.until(async () => { await t.round('B'); return t.read('B', 'a.txt') === 'for both\n'; }, 'B has it', 120_000);
    expect(t.stored(), 'C still needs it').toBeGreaterThan(0);
    t.wake('C');
    await W.until(async () => { await t.round('C'); return t.read('C', 'a.txt') === 'for both\n'; }, 'C has it', 120_000);
  }, 600_000);

  it('both edited while apart: both versions are kept on both', async () => {
    const t = await world(['A', 'B']);
    t.sleep('B');
    t.write('A', 'a.txt', 'from the laptop\n');
    await storedBy(t, 'A', () => t.stored() >= 2, 'stored');
    t.sleep('A'); t.write('B', 'a.txt', 'from the desktop\n'); t.wake('B');
    const both = (n: string): string[] => fs.readdirSync(t.S[n].root).filter((f) => !f.startsWith('.')).map((f) => t.read(n, f)!).sort();
    await W.until(async () => { await t.round('B'); return both('B').length === 2; }, 'the desktop keeps both', 120_000);
    await storedBy(t, 'B', () => t.stored() >= 2, 'the desktop stores its answer for the sleeping laptop');
    t.sleep('B'); t.wake('A');
    await W.until(async () => { await t.round('A'); return both('A').length === 2; }, 'the laptop has both', 120_000);
    expect(both('A')).toEqual(both('B'));
  }, 600_000);

  it('the wait before the next store grows with the size of the last', () => {
    expect(keepGapMs(0)).toBe(120_000);
    expect(keepGapMs(KEEP_MAX_BYTES)).toBeGreaterThan(10 * 60_000);
  });
});
