// Review round on the resume work: guaranteed end events, busy holders, kept copies on the holder, a damaged or lying note, a corrupt journal, look-alike folders, and secrets that only live in history.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { CHAT, jobRig, until } from './fetch-rig';
import { beginBody, KIND_FETCH_BEGIN } from '../../../src/main/mesh/files/fetch-wire';
import type { HeldProject } from '../../../src/main/mesh/files/fetch';
import { listFiles } from './world';

const last = <T extends { type: string }>(es: T[], t: string): T | undefined => [...es].reverse().find((e) => e.type === t);
const count = (es: Array<{ type: string }>, t: string): number => es.filter((e) => e.type === t).length;
const SLOW = { clientOpts: { pieceWaitMs: 120, pieceTries: 2 } };
const waiting = (es: Array<{ type: string; phase?: string }>): boolean => es.some((e) => e.type === 'progress' && e.phase === 'waiting');
function cutter(r: Awaited<ReturnType<typeof jobRig>>, from: number): { cutting: boolean; asked: number[] } {
  const s = { cutting: true, asked: [] as number[] };
  r.drop.push((k, _f, _t, b) => { if (k === 'fetch.get') s.asked.push(b.index); return s.cutting && k === 'fetch.chunk' && b.index >= from; });
  return s;
}
const big = (r: { folderA: string }): void => fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_200_000));
const tempIn = (parent: string): string => path.join(parent, fs.readdirSync(parent).find((n) => n.includes('.yc-copying-'))!);
const keptIndex = (r: Awaited<ReturnType<typeof jobRig>>): string => path.join(r.world.devs.get('A')!.project.outDir, 'fetch-kept.json');

describe('a holder that is busy (or short of room) while a copy continues: the copy goes back to waiting', () => {
  it('busy during a resume keeps the partial and tries again; no failure', async () => {
    const r = await jobRig(SLOW); big(r); const c = cutter(r, 2);
    const orig = r.client.begin.bind(r.client); let n = 0;
    r.client.begin = async (...a: Parameters<typeof orig>) => (++n === 2 ? { ok: false as const, reason: 'busy' as const } : orig(...a));
    await r.fetcher.start(CHAT); await until(() => waiting(r.events));
    const partial = tempIn(path.join(r.homeB, 'YouCoded Projects'));
    c.cutting = false;
    await until(() => !!last(r.events, 'done'), 25000);
    expect(n).toBeGreaterThanOrEqual(3); expect(count(r.events, 'failed')).toBe(0); expect(fs.existsSync(partial)).toBe(false);
  }, 40000);
});

describe('exactly one final event, whatever goes wrong at the end', () => {
  it('the list of copies breaks right after the rename: the copy is still told as done, once, with no unhandled error', async () => {
    let r!: Awaited<ReturnType<typeof jobRig>>;
    r = await jobRig({}, { registerSync: async (folder, project) => { r.registered.push({ folder, project }); fs.rmSync(r.journal); fs.mkdirSync(r.journal); } }); big(r);   // sync is switched on after the rename; the list path becomes a folder, so every write to it fails
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(count(r.events, 'done')).toBe(1); expect(count(r.events, 'failed')).toBe(0);
  }, 40000);
  it('the list breaks in the middle: one failed (error), once, and nothing is left or visible', async () => {
    const r = await jobRig(); big(r);
    r.drop.push((k, _f, _t, b) => { if (k === 'fetch.chunk' && b.index === 2) { fs.rmSync(r.journal); fs.mkdirSync(r.journal); } return false; });
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(count(r.events, 'failed')).toBe(1); expect(count(r.events, 'done')).toBe(0);
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects', 'work'))).toBe(false);
  }, 40000);
  it('the same for a Stop: one failed(cancelled), the folders are gone', async () => {
    const r = await jobRig(SLOW); big(r); cutter(r, 2);
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start');
    await until(() => waiting(r.events));
    fs.rmSync(r.journal); fs.mkdirSync(r.journal);
    r.fetcher.cancel(s.job); await r.fetcher.idle();
    expect(count(r.events, 'failed')).toBe(1); expect(count(r.events, 'done')).toBe(0);
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);
  }, 30000);
});

describe('the copy the holder keeps', () => {
  const heldOf = (r: Awaited<ReturnType<typeof jobRig>>): HeldProject => r.chats.get(CHAT) as HeldProject;
  const daysOld = (file: string, days: number): void => { const at = new Date(Date.now() - days * 24 * 3600_000); fs.utimesSync(file, at, at); };
  const bundles = (r: Awaited<ReturnType<typeof jobRig>>): string[] => fs.readdirSync(heldOf(r).project.outDir).filter((n) => n.endsWith('.bundle'));
  const stopJob = async (r: Awaited<ReturnType<typeof jobRig>>): Promise<void> => { r.fetcher.cancel(JSON.parse(fs.readFileSync(r.journal, 'utf8')).jobs[0].job); await r.fetcher.idle(); };

  it('is kept after a cut, never lives inside the project\'s own history, and goes when the asker leaves the group', async () => {
    const r = await jobRig({ ...SLOW, holderOpts: { idleMs: 60 } }); big(r); cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r.events));
    await until(() => fs.existsSync(keptIndex(r)));
    const g = (args: string[]) => execFileSync('git', args, { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, GIT_DIR: path.join(r.folderA, '.youcoded', 'sync.git'), GIT_CONFIG_GLOBAL: '/dev/null' } }).toString();
    expect(g(['ls-tree', '-r', '--name-only', 'refs/heads/main']).split('\n').filter((p) => p.startsWith('.youcoded'))).toEqual([]);   // the hidden folder (and the kept file in it) is never part of the project
    await r.holder.sweepHeld([heldOf(r)]);
    expect(fs.existsSync(keptIndex(r))).toBe(true);
    r.members.clear();
    await r.holder.sweepHeld([heldOf(r)]);
    expect(fs.existsSync(keptIndex(r))).toBe(false);
    expect(bundles(r)).toEqual([]);
    await stopJob(r);
  }, 40000);

  // a Stop pressed while this device is out of reach never arrives; past the asker's own limit on a copy job nobody can still be collecting
  it('goes once it is older than a copy job may be, and not a day sooner', async () => {
    const r = await jobRig({ ...SLOW, holderOpts: { idleMs: 60 } }); big(r); cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r.events)); await until(() => fs.existsSync(keptIndex(r)));
    daysOld(keptIndex(r), 6);
    await r.holder.sweepHeld([heldOf(r)]);
    expect(fs.existsSync(keptIndex(r))).toBe(true);
    daysOld(keptIndex(r), 8);
    await r.holder.sweepHeld([heldOf(r)]);
    expect(fs.existsSync(keptIndex(r))).toBe(false);
    expect(bundles(r)).toEqual([]);
    await stopJob(r);
  }, 40000);

  it('is never removed while it is being sent, however old its note says it is', async () => {
    const r = await jobRig({ ...SLOW, holderOpts: { idleMs: 60_000 } }); big(r); cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r.events));
    const [name] = bundles(r);
    fs.writeFileSync(keptIndex(r), JSON.stringify({ id: name.slice('fetch-'.length, -'.bundle'.length), req: 'r', tip: 'a'.repeat(40), count: 1, total: 1, sha: '00'.repeat(32), sender: [...r.members][0] }));
    daysOld(keptIndex(r), 8);
    await r.holder.sweepHeld([heldOf(r)]);
    expect(bundles(r)).toEqual([name]);
    await stopJob(r);
  }, 40000);

  it('is not handed to a different device: that device\'s request removes it and gets its own cut', async () => {
    const r = await jobRig({ ...SLOW, holderOpts: { idleMs: 60 } }); big(r); cutter(r, 2);
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start');
    await until(() => waiting(r.events)); await until(() => fs.existsSync(keptIndex(r)));
    const other = Buffer.alloc(16, 7).toString('hex'); r.members.add(other);
    await r.holder.onFrame({ header: { kind: KIND_FETCH_BEGIN, from: Buffer.from(other, 'hex') }, body: beginBody({ id: 'zz9zz9zz9', project: 'p1', chat: CHAT }) } as never);
    const kept = fs.existsSync(keptIndex(r)) ? JSON.parse(fs.readFileSync(keptIndex(r), 'utf8')) : null;
    expect(kept).toBeNull();                                                                              // B's kept copy was dropped, not given to the other device
    r.holder.end(other, 'zz9zz9zz9'); r.fetcher.cancel(s.job); await r.fetcher.idle();
  }, 40000);

  it('goes at once when the person presses Stop while the copy waits (the holder is told)', async () => {
    const r = await jobRig({ ...SLOW, holderOpts: { idleMs: 60 } }); big(r); cutter(r, 2);
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start');
    await until(() => waiting(r.events)); await until(() => fs.existsSync(keptIndex(r)));
    r.fetcher.cancel(s.job); await r.fetcher.idle();
    await until(() => !fs.existsSync(keptIndex(r)));
  }, 40000);
});

describe('a note about the partial file that does not tell the truth', () => {
  it('a note claiming pieces the file does not hold: only the pieces inside the file are trusted; the rest are asked for', async () => {
    const r = await jobRig(SLOW); big(r); const c = cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r.events));
    r.fetcher.suspendAll(); await r.fetcher.idle();
    const temp = tempIn(path.join(r.homeB, 'YouCoded Projects')); const note = path.join(temp, '.youcoded', 'fetch-partial.json');
    const st = JSON.parse(fs.readFileSync(note, 'utf8')); st.have = Buffer.alloc(Math.ceil(st.parts / 8), 0xff).toString('base64'); fs.writeFileSync(note, JSON.stringify(st));   // "every piece is here"
    const bundle = path.join(temp, '.youcoded', 'mesh-files', fs.readdirSync(path.join(temp, '.youcoded', 'mesh-files')).find((n) => n.startsWith('fetch-'))!);
    fs.truncateSync(bundle, 256 * 1024 * 2);                                                              // but the file only holds two
    c.cutting = false; c.asked.length = 0; r.events.length = 0;
    expect(await r.newFetcher().sweep()).toMatchObject({ resumed: 1 });
    await until(() => !!last(r.events, 'done'), 25000);
    expect(c.asked).toContain(2); expect(c.asked).not.toContain(0);
    expect(fs.readFileSync(path.join(r.homeB, 'YouCoded Projects', 'work', 'big.bin')).equals(fs.readFileSync(path.join(r.folderA, 'big.bin')))).toBe(true);
  }, 40000);

  it('a damaged piece makes the copy restart from nothing (the pieces are asked for again), quietly', async () => {
    const r = await jobRig(SLOW); big(r); const c = cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r.events));
    const temp = tempIn(path.join(r.homeB, 'YouCoded Projects'));
    const bundle = path.join(temp, '.youcoded', 'mesh-files', fs.readdirSync(path.join(temp, '.youcoded', 'mesh-files')).find((n) => n.startsWith('fetch-'))!);
    const fd = fs.openSync(bundle, 'r+'); fs.writeSync(fd, Buffer.alloc(64, 0xab), 0, 64, 100); fs.closeSync(fd);
    c.cutting = false; c.asked.length = 0;
    await until(() => !!last(r.events, 'done'), 25000);
    expect(count(r.events, 'failed')).toBe(0);
    expect(c.asked).toContain(0);                                                                         // piece 0 was trusted by the note, so it is only asked for again if the copy started over
  }, 50000);
});

describe('the list of copies in progress and what the sweep may touch', () => {
  it('an unreadable list is set aside, a new one started, later copies work, and no folder is removed on its word', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    const lookalike = path.join(r.homeB, 'YouCoded Projects', '.work.yc-copying-0123456789abcdef'); fs.mkdirSync(path.join(lookalike, '.youcoded'), { recursive: true });
    fs.writeFileSync(path.join(lookalike, '.youcoded', 'fetch-in-progress'), '0123456789abcdef'); fs.writeFileSync(path.join(lookalike, 'mine.txt'), 'mine');
    fs.writeFileSync(r.journal, '{ not json');
    expect(await r.fetcher.sweep()).toEqual({ removed: 0, resumedSync: 0, resumed: 0 });
    expect(fs.readdirSync(path.dirname(r.journal)).some((n) => n.includes('fetch-jobs.json.corrupt-'))).toBe(true);
    expect(fs.readFileSync(path.join(lookalike, 'mine.txt'), 'utf8')).toBe('mine');                      // left where it is
    fs.rmSync(lookalike, { recursive: true });
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(last(r.events, 'done')).toBeTruthy();
  }, 30000);

  it('a folder shaped like a copy folder is not removed without its marker, or when the journal names another path', async () => {
    const r = await jobRig(); const parent = path.join(r.homeB, 'X'); fs.mkdirSync(parent, { recursive: true });
    const noMarker = path.join(parent, '.p.yc-copying-0123456789abcdef'); fs.mkdirSync(noMarker); fs.writeFileSync(path.join(noMarker, 'mine.txt'), 'mine');
    const wrongPath = path.join(parent, '.q.yc-copying-fedcba9876543210'); fs.mkdirSync(path.join(wrongPath, '.youcoded'), { recursive: true });
    fs.writeFileSync(path.join(wrongPath, '.youcoded', 'fetch-in-progress'), 'fedcba9876543210'); fs.writeFileSync(path.join(wrongPath, 'mine.txt'), 'mine');
    fs.writeFileSync(r.journal, JSON.stringify({ version: 1, jobs: [
      { job: '0123456789abcdef', temp: noMarker, dest: path.join(parent, 'p'), project: 'p1', source: '/s/p' },
      { job: 'fedcba9876543210', temp: wrongPath, dest: path.join(parent, 'elsewhere', 'q'), project: 'p2', source: '/s/q' },   // dest + job do not give this path
    ] }));
    expect(await r.fetcher.sweep()).toEqual({ removed: 0, resumedSync: 0, resumed: 0 });
    expect(fs.readFileSync(path.join(noMarker, 'mine.txt'), 'utf8')).toBe('mine'); expect(fs.readFileSync(path.join(wrongPath, 'mine.txt'), 'utf8')).toBe('mine');
  });

  it('a sweep while the copy is alive in this process leaves it alone', async () => {
    const r = await jobRig(SLOW); big(r); cutter(r, 2);
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start'); await until(() => waiting(r.events));
    expect(await r.fetcher.sweep()).toEqual({ removed: 0, resumedSync: 0, resumed: 0 });
    r.fetcher.cancel(s.job); await r.fetcher.idle();
  }, 30000);

  it('a copy resumed after a restart is checked again before the rename: a destination that now overlaps a synced project is refused and cleaned up', async () => {
    const r = await jobRig(SLOW); big(r); const c = cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r.events));
    r.fetcher.suspendAll(); await r.fetcher.idle();
    r.synced.push(path.join(r.homeB, 'YouCoded Projects'));                                                // the person made this folder a synced project meanwhile
    c.cutting = false; r.events.length = 0;
    await r.newFetcher().sweep();
    await until(() => !!last(r.events, 'failed'), 25000);
    expect(last(r.events, 'failed')).toMatchObject({ failure: { reason: 'inside-another-project' } });
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);                            // the temp folder and the folder made for it are gone
    expect(r.registered).toEqual([]);
  }, 40000);
});

describe('a secret that only lives in history behaves exactly as in continuous sync', () => {
  it('the copy succeeds, the history travels, and the secret path is never written to this device', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x'); await r.world.devs.get('A')!.project.pump();
    fs.writeFileSync(path.join(r.folderA, '.npmrc'), 'token-from-long-ago');
    const g = (args: string[]) => execFileSync('git', args, { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, GIT_DIR: path.join(r.folderA, '.youcoded', 'sync.git'), GIT_WORK_TREE: r.folderA, GIT_CONFIG_GLOBAL: '/dev/null' } });
    g(['add', '-f', '.npmrc']); g(['commit', '-q', '-m', 'old']);                                           // the secret is in the history AND in the newest snapshot
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(last(r.events, 'done')).toBeTruthy(); expect(count(r.events, 'failed')).toBe(0);
    const dest = path.join(r.homeB, 'YouCoded Projects', 'work');
    expect(listFiles(dest)).toEqual(['a.txt']); expect(fs.existsSync(path.join(dest, '.npmrc'))).toBe(false);
    expect(r.registered).toHaveLength(1);
  }, 30000);
});
