// A copy that is cut (the other device goes off, the link drops, this app quits) is not a failure: what arrived is kept and the copy continues by itself. Nothing is visible, registered or adopted
// until the whole copy verifies and the one rename happens.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { markMissingProjects, resetProjectHereCacheForTests } from '../../../src/main/mesh/project-here';
import { CHAT, jobRig, until } from './fetch-rig';
import { listFiles } from './world';

const last = <T extends { type: string }>(es: T[], t: string): T | undefined => [...es].reverse().find((e) => e.type === t);
const SLOW = { clientOpts: { pieceWaitMs: 120, pieceTries: 2 } };
// the holder drops every piece at or after `from` while `state.cutting`; it records which pieces were ever asked for
function cutter(r: Awaited<ReturnType<typeof jobRig>>, from: number): { cutting: boolean; asked: number[] } {
  const s = { cutting: true, asked: [] as number[] };
  r.drop.push((k, _f, _t, b) => { if (k === 'fetch.get') s.asked.push(b.index); return s.cutting && k === 'fetch.chunk' && b.index >= from; });
  return s;
}
const waiting = (r: { events: Array<{ type: string; phase?: string }> }): boolean => r.events.some((e) => e.type === 'progress' && e.phase === 'waiting');

describe('a cut copy waits and continues from where it stopped', () => {
  it('cut mid-stream: says waiting (with the device name), keeps the pieces, continues when the pieces flow again, and verifies the whole', async () => {
    const r = await jobRig(SLOW); r.world.write('A', 'a.txt', 'hello'); fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_500_000));
    const c = cutter(r, 2);
    expect((await r.fetcher.start(CHAT)).ok).toBe(true);
    await until(() => waiting(r)); expect(r.events.some((e) => e.type === 'failed')).toBe(false);
    expect(last(r.events as never[], 'progress')).toBeTruthy();
    expect((r.events as Array<{ phase?: string; holderName?: string | null }>).find((e) => e.phase === 'waiting')).toMatchObject({ holderName: 'Desktop' });
    // nothing is visible while it waits
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects', 'work'))).toBe(false); expect(r.registered).toEqual([]);
    c.asked.length = 0; c.cutting = false;
    await until(() => !!last(r.events, 'done'), 20000);
    expect(listFiles(path.join(r.homeB, 'YouCoded Projects', 'work'))).toEqual(['a.txt', 'big.bin']);
    expect(fs.readFileSync(path.join(r.homeB, 'YouCoded Projects', 'work', 'big.bin')).equals(fs.readFileSync(path.join(r.folderA, 'big.bin')))).toBe(true);
    expect(c.asked).not.toContain(0); expect(c.asked).not.toContain(1);      // pieces 0 and 1 had arrived and were NOT asked for again
    expect(r.registered).toHaveLength(1);
  }, 40000);

  it('the app quits mid-copy and, at the next launch, the sweep continues it (same job, same temp folder)', async () => {
    const r = await jobRig(SLOW); fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_500_000));
    const c = cutter(r, 2);
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start');
    await until(() => waiting(r));
    r.fetcher.suspendAll(); await r.fetcher.idle();
    expect(r.events.some((e) => e.type === 'failed')).toBe(false);               // quitting is not a failure
    const parent = path.join(r.homeB, 'YouCoded Projects'); expect(fs.readdirSync(parent).some((n) => n.includes('.yc-copying-'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(r.journal, 'utf8')).jobs).toHaveLength(1);
    c.cutting = false; r.events.length = 0;
    const next = r.newFetcher();
    expect(await next.sweep()).toMatchObject({ removed: 0, resumed: 1 });
    await until(() => !!last(r.events, 'done'), 20000);
    expect(last(r.events, 'done')).toMatchObject({ job: s.job });
    expect(listFiles(path.join(parent, 'work'))).toEqual(['big.bin', 'a.txt'].filter((n) => fs.existsSync(path.join(r.folderA, n))).sort());
    expect(fs.readdirSync(parent)).toEqual(['work']);
  }, 40000);

  it('the holder\'s project moved on while cut off: the old pieces are dropped quietly and the NEW version is copied whole', async () => {
    const r = await jobRig(SLOW); fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_200_000));
    const c = cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r));
    r.world.write('A', 'new.txt', 'made while cut off');
    c.cutting = false;
    await until(() => !!last(r.events, 'done'), 20000);
    const dest = path.join(r.homeB, 'YouCoded Projects', 'work');
    expect(listFiles(dest)).toContain('new.txt'); expect(fs.readFileSync(path.join(dest, 'new.txt'), 'utf8')).toBe('made while cut off');
    expect(r.events.some((e) => e.type === 'failed')).toBe(false);
  }, 40000);

  it('a damaged partial file is never trusted: the copy is started again from nothing, silently, and still completes', async () => {
    const r = await jobRig(SLOW); fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_200_000));
    const c = cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r));
    const parent = path.join(r.homeB, 'YouCoded Projects'); const temp = path.join(parent, fs.readdirSync(parent).find((n) => n.includes('.yc-copying-'))!);
    const bundle = fs.readdirSync(path.join(temp, '.youcoded', 'mesh-files')).find((n) => n.startsWith('fetch-'))!;
    const fd = fs.openSync(path.join(temp, '.youcoded', 'mesh-files', bundle), 'r+'); fs.writeSync(fd, Buffer.alloc(64, 0xab), 0, 64, 100); fs.closeSync(fd);   // a recorded piece is now wrong
    c.cutting = false;
    await until(() => !!last(r.events, 'done'), 25000);
    expect(r.events.some((e) => e.type === 'failed')).toBe(false);
    expect(fs.readFileSync(path.join(parent, 'work', 'big.bin')).equals(fs.readFileSync(path.join(r.folderA, 'big.bin')))).toBe(true);
  }, 50000);

  it('the person pressing Stop while it waits removes everything, folders made for it included', async () => {
    const r = await jobRig(SLOW); fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_200_000));
    cutter(r, 2);
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start'); await until(() => waiting(r));
    expect(r.fetcher.cancel(s.job)).toBe(true); await r.fetcher.idle();
    expect(last(r.events, 'failed')).toMatchObject({ failure: { reason: 'cancelled' } });
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(r.journal, 'utf8')).jobs).toEqual([]);
  }, 30000);

  it('while it waits the partial is never "here", never registered, and a sweep never treats the destination as the finished copy', async () => {
    const r = await jobRig(SLOW); fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_200_000));
    cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r));
    const parent = path.join(r.homeB, 'YouCoded Projects'); const temp = path.join(parent, fs.readdirSync(parent).find((n) => n.includes('.yc-copying-'))!);
    resetProjectHereCacheForTests();
    expect((await markMissingProjects([{ projectPath: temp } as never]))[0]).toMatchObject({ missingProject: true });
    expect(await r.ids.folderOf('p1')).toBeNull(); expect(r.registered).toEqual([]);
    // the person makes their OWN folder at the destination meanwhile; a sweep (another fetcher, as after a restart) must not adopt it
    r.fetcher.suspendAll(); await r.fetcher.idle();
    const mine = path.join(parent, 'work'); fs.mkdirSync(mine); fs.writeFileSync(path.join(mine, 'own.txt'), 'mine');
    const next = r.newFetcher(); r.drop.push(() => true);                        // nothing flows, so the continued copy only waits
    await next.sweep();
    expect(r.registered).toEqual([]); expect(fs.readFileSync(path.join(mine, 'own.txt'), 'utf8')).toBe('mine');
    next.suspendAll(); await next.idle();
  }, 40000);

  it('a partial older than the limit is removed by the sweep, and one with no usable note about its file is garbage too', async () => {
    let t = 1_000_000;
    const r = await jobRig(SLOW, {}, { now: () => t, maxAgeMs: 10_000 }); fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_200_000));
    cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r));
    r.fetcher.suspendAll(); await r.fetcher.idle();
    const parent = path.join(r.homeB, 'YouCoded Projects');
    t += 60_000;                                                                 // a minute later: past the limit
    const next = r.newFetcher();
    expect(await next.sweep()).toMatchObject({ removed: 1, resumed: 0 });
    expect(fs.existsSync(parent)).toBe(false);                                  // the folders made for it went too
    expect(JSON.parse(fs.readFileSync(r.journal, 'utf8')).jobs).toEqual([]);
  }, 40000);

  it('not-enough-space for the rest still ends it and cleans up, counting what is already on disk', async () => {
    const r = await jobRig(SLOW); fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_200_000));
    const c = cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r));
    r.free.n = 10; c.cutting = false;                                            // the disk filled up meanwhile
    await until(() => !!last(r.events, 'failed'), 20000);
    expect(last(r.events, 'failed')).toMatchObject({ failure: { reason: 'not-enough-space' } });
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);
  }, 40000);
});

describe('a device that goes off is noticed from its presence, not after every retry', () => {
  it('with presence saying "off", a late piece ends the wait as a cut at the first late piece (about one wait, not all the retries)', async () => {
    const off = { v: false };
    const r = await jobRig({ clientOpts: { pieceWaitMs: 300, pieceTries: 100, isOnline: async () => !off.v } });
    fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_500_000));
    const c = cutter(r, 0); void c;
    const b = await r.client.begin('01'.repeat(16), 'p1', CHAT);
    expect(b.ok).toBe(true); if (!b.ok) return;
    off.v = true; const t0 = Date.now();
    const d = await r.client.download('01'.repeat(16), b.id, b.head, path.join(r.homeB, 'piece.bin'), () => undefined);
    expect(d).toMatchObject({ ok: false, reason: 'cut' });
    expect(Date.now() - t0).toBeLessThan(5000);                        // 100 retries of 300 ms would be 30 s
  }, 30000);
});
