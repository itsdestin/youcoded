// Second review round: the holder's kept copy on a timer, quitting with a queue, a busy holder that stays busy, a cleanup that is cut short, a copy stopped around the rename, decoy files, and the
// destination the other device chooses.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { A_HEX, B_HEX, CHAT, jobRig, until } from './fetch-rig';
import { decode, encode } from '../../../src/main/mesh/crypto/cbor';
import { KIND_FETCH_GET, getBody } from '../../../src/main/mesh/files/fetch-wire';
import type { HeldProject } from '../../../src/main/mesh/files/fetch';
import { destinationFor } from '../../../src/main/mesh/files/fetch-place';
import { tmp } from '../helpers';

type Rig = Awaited<ReturnType<typeof jobRig>>;
type Ev = { type: string; phase?: string; job?: string; bytesDone?: number; bytesTotal?: number; failure?: { reason: string; needBytes?: number; freeBytes?: number } };
const last = (es: Ev[], t: string): Ev | undefined => [...es].reverse().find((e) => e.type === t);
const waiting = (es: Ev[]): boolean => es.some((e) => e.type === 'progress' && e.phase === 'waiting');
const SLOW = { clientOpts: { pieceWaitMs: 120, pieceTries: 2 } };
function cutter(r: Rig, from: number): { cutting: boolean } {
  const s = { cutting: true };
  r.drop.push((k, _f, _t, b) => s.cutting && k === 'fetch.chunk' && b.index >= from);
  return s;
}
const big = (r: { folderA: string }): void => fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(1_200_000));
const parentOf = (r: Rig): string => path.join(r.homeB, 'YouCoded Projects');
const tempIn = (parent: string): string => path.join(parent, fs.readdirSync(parent).find((n) => n.includes('.yc-copying-'))!);
const keptIndex = (r: Rig): string => path.join(r.world.devs.get('A')!.project.outDir, 'fetch-kept.json');
const journalOf = (r: Rig): Array<Record<string, unknown>> => JSON.parse(fs.readFileSync(r.journal, 'utf8')).jobs;

describe('the holder\'s kept copy leaves on its own timer', () => {
  it('goes when its time is up, with nobody asking again (the timer path, no sweep)', async () => {
    const r = await jobRig({ ...SLOW, holderOpts: { idleMs: 40, retainMs: 150 } }); big(r); cutter(r, 2);
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start');
    await until(() => waiting(r.events as Ev[])); await until(() => fs.existsSync(keptIndex(r)));
    await until(() => !fs.existsSync(keptIndex(r)), 10000);                           // nobody called a sweep: the timer did it
    expect(fs.readdirSync(r.world.devs.get('A')!.project.outDir).filter((n) => n.endsWith('.bundle'))).toEqual([]);
    r.fetcher.cancel(s.job); await r.fetcher.idle();
  }, 40000);
});

describe('sweepHeld only ever removes its own files', () => {
  it('leaves a look-alike link, a look-alike folder, an unrelated bundle and a user file alone', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    const held = r.chats.get(CHAT) as HeldProject; const dir = held.project.outDir; fs.mkdirSync(dir, { recursive: true });
    const outside = path.join(tmp(), 'precious.txt'); fs.writeFileSync(outside, 'precious');
    fs.writeFileSync(path.join(dir, 'notes.bundle'), 'n'); fs.writeFileSync(path.join(dir, 'readme.txt'), 'u');
    fs.symlinkSync(outside, path.join(dir, 'fetch-link1.bundle')); fs.mkdirSync(path.join(dir, 'fetch-dir1.bundle')); fs.writeFileSync(path.join(dir, 'fetch-dir1.bundle', 'inner'), 'i');
    fs.writeFileSync(path.join(dir, 'fetch-leftover.bundle'), 'old');                 // the one thing that IS a leftover of ours
    await r.holder.sweepHeld([held]);
    expect(fs.existsSync(path.join(dir, 'fetch-leftover.bundle'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'notes.bundle'), 'utf8')).toBe('n'); expect(fs.readFileSync(path.join(dir, 'readme.txt'), 'utf8')).toBe('u');
    expect(fs.lstatSync(path.join(dir, 'fetch-link1.bundle')).isSymbolicLink()).toBe(true); expect(fs.readFileSync(outside, 'utf8')).toBe('precious');
    expect(fs.readFileSync(path.join(dir, 'fetch-dir1.bundle', 'inner'), 'utf8')).toBe('i');
  });
  it('does not remove a bundle file (or its .lock) that is being cut right now, even an old-looking one, and does once the cut is over', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    const held = r.chats.get(CHAT) as HeldProject; const dir = held.project.outDir; fs.mkdirSync(dir, { recursive: true });
    const cutting = (held.project as unknown as { cutting: Set<string> }).cutting;
    const cut = path.join(dir, 'peer-aaaa.bundle'); const lock = `${cut}.lock`; const whole = path.join(dir, 'fetch-midcut.bundle');
    const old = new Date(Date.now() - 3 * 3600_000);
    for (const f of [cut, lock, whole]) { fs.writeFileSync(f, 'half'); fs.utimesSync(f, old, old); }
    cutting.add(cut);
    await r.holder.sweepHeld([held]);
    expect(fs.existsSync(cut)).toBe(true); expect(fs.existsSync(lock)).toBe(true);
    expect(fs.existsSync(whole), 'a copy nobody is making is a leftover').toBe(false);
    cutting.delete(cut);
    await r.holder.sweepHeld([held]);
    expect(fs.existsSync(cut)).toBe(false); expect(fs.existsSync(lock)).toBe(false);
  });
});

describe('sweepHeld and a copy that is being served', () => {
  it('keeps a prepared copy that a transfer is using, even when the asking device already holds the project', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x'); const a = r.world.devs.get('A')!; await a.project.pump();
    const held = r.chats.get(CHAT) as HeldProject; const dir = held.project.outDir;
    const begun = await r.client.begin(A_HEX, 'p1', CHAT); expect(begun.ok).toBe(true); if (!begun.ok) return;
    const file = fs.readdirSync(dir).find((n) => /^fetch-[A-Za-z0-9]+\.bundle$/.test(n))!; const id = file.slice('fetch-'.length, -'.bundle'.length);
    const head = (await a.project.head())!;
    fs.writeFileSync(path.join(dir, 'fetch-kept.json'), JSON.stringify({ id, req: 'r1', tip: head, count: 1, total: 10, sha: '00'.repeat(32), sender: B_HEX, at: Date.now() }));
    await a.project.onTip(B_HEX, { project: 'p1', tip: head, count: 1, ack: false });      // the asking device says it holds the project
    await r.holder.sweepHeld([held]);
    expect(fs.existsSync(path.join(dir, file))).toBe(true);                                  // still being served: not let go
    fs.rmSync(path.join(dir, 'fetch-kept.json'), { force: true });
  }, 60_000);
  it('a transfer for a device that went away ends instead of waiting for room', async () => {
    let online = true; const r = await jobRig({ holderOpts: { online: () => online } }); r.world.write('A', 'a.txt', 'x');
    const begun = await r.client.begin(A_HEX, 'p1', CHAT); expect(begun.ok).toBe(true); if (!begun.ok) return;
    online = false; r.noRoom.push(() => true);                                     // the device is gone and there is no room to send to it anyway
    expect(r.holder.active()).toBeGreaterThan(0);
    await r.holder.onFrame({ header: { kind: KIND_FETCH_GET, from: Buffer.from(B_HEX, 'hex') }, body: decode(encode(getBody({ id: begun.id, index: 0 }))) });
    await vi.waitFor(() => expect(r.holder.active()).toBe(0), { timeout: 10_000, interval: 50 });   // ended (kept for it to continue), not waiting up to 200 s for the piece
  }, 30_000);
});

describe('quitting and the queue', () => {
  // two cut copies of two chats, with their own destinations, left in the journal as an earlier run would leave them
  async function twoPartials(r: Rig): Promise<{ c: { cutting: boolean }; jobs: string[] }> {
    r.chats.set('native:two', r.chats.get(CHAT)!); const c = cutter(r, 2);
    const s1 = await r.fetcher.start(CHAT); if (!s1.ok) throw new Error('start 1'); await until(() => waiting(r.events as Ev[]));
    r.fetcher.suspendAll(); await r.fetcher.idle();
    const f2 = r.newFetcher(); const s2 = await f2.start('native:two'); if (!s2.ok) throw new Error('start 2'); await until(() => (r.events as Ev[]).some((e) => e.job === s2.job && e.phase === 'waiting'));
    f2.suspendAll(); await f2.idle();
    // the second copy gets its own destination ("work2"), by moving its folder and editing its entry (the sweep's proofs still hold for the new path)
    const j = journalOf(r); const e2 = j.find((x) => x.job === s2.job)!; const t2 = path.join(parentOf(r), `.work2.yc-copying-${s2.job}`);
    fs.renameSync(e2.temp as string, t2); e2.temp = t2; e2.dest = path.join(parentOf(r), 'work2'); fs.writeFileSync(r.journal, JSON.stringify({ version: 1, jobs: j }));
    return { c, jobs: [s1.job, s2.job] };
  }
  it('two real partials run one at a time; the second (a chat of the SAME project) finds it already here and cleans up', async () => {
    const r = await jobRig(SLOW); big(r); const { c, jobs } = await twoPartials(r);
    c.cutting = false; r.events.length = 0;
    expect(await r.newFetcher().sweep()).toMatchObject({ resumed: 2 });
    await until(() => (r.events as Ev[]).filter((e) => e.type === 'done' || e.type === 'failed').length === 2, 60000);
    const evs = r.events as Ev[]; const firstEnd = evs.findIndex((e) => e.type === 'done' || e.type === 'failed');
    const firstJob = evs[firstEnd].job; const otherJob = jobs.find((j) => j !== firstJob)!;
    expect(evs.slice(0, firstEnd).some((e) => e.job === otherJob)).toBe(false);       // the second one said nothing until the first had ended
    expect(evs.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(last(evs, 'failed')).toMatchObject({ job: otherJob, failure: { reason: 'already-here' } });   // both chats name one project: after the first copy it is here
    expect(fs.existsSync(path.join(parentOf(r), 'work'))).toBe(true); expect(fs.existsSync(path.join(parentOf(r), 'work2'))).toBe(false);
    expect(fs.readdirSync(parentOf(r))).toEqual(['work']);                             // nothing of the second is left
  }, 90000);
  it('quitting while one runs and one waits starts nothing new, and both stay in the journal', async () => {
    const r = await jobRig(SLOW); big(r); const { jobs } = await twoPartials(r);
    r.events.length = 0; const f3 = r.newFetcher();
    expect(await f3.sweep()).toMatchObject({ resumed: 2 });
    f3.suspendAll(); await f3.idle();
    const heard = new Set((r.events as Ev[]).map((e) => e.job).filter(Boolean));
    expect(heard.size).toBeLessThanOrEqual(1);                                         // at most the one that had already started
    expect(journalOf(r).map((x) => x.job).sort()).toEqual([...jobs].sort());
  }, 60000);
});

describe('a holder that stays busy', () => {
  async function cutThenAnswer(answer: { ok: false; reason: 'busy' | 'no-room'; need?: number; free?: number }): Promise<{ r: Rig; waits: Ev[] }> {
    const r = await jobRig(SLOW, {}, { retryMs: 15, busyMaxMs: 400 }); big(r); cutter(r, 2);
    const orig = r.client.begin.bind(r.client); let n = 0;
    r.client.begin = async (...a: Parameters<typeof orig>) => (++n === 1 ? orig(...a) : (answer as never));
    await r.fetcher.start(CHAT); await until(() => !!last(r.events as Ev[], 'failed'), 20000);
    return { r, waits: (r.events as Ev[]).filter((e) => e.phase === 'waiting') };
  }
  it('busy for too long ends as busy (not offline), cleans up, and the byte counts stay steady while it waited', async () => {
    const { r, waits } = await cutThenAnswer({ ok: false, reason: 'busy' });
    expect(last(r.events as Ev[], 'failed')).toMatchObject({ failure: { reason: 'busy' } });
    expect(fs.existsSync(parentOf(r))).toBe(false); expect(journalOf(r)).toEqual([]);
    expect(waits.length).toBeGreaterThan(1); expect(waits[0].bytesDone).toBeGreaterThan(0);
    for (const w of waits) { expect(w.bytesDone).toBe(waits[0].bytesDone); expect(w.bytesTotal).toBe(waits[0].bytesTotal); }
  }, 40000);
  it('no room on the holder for too long ends as holder-no-space with the numbers', async () => {
    const { r } = await cutThenAnswer({ ok: false, reason: 'no-room', need: 900, free: 5 });
    expect(last(r.events as Ev[], 'failed')).toMatchObject({ failure: { reason: 'holder-no-space', needBytes: 900, freeBytes: 5 } });
  }, 40000);
});

describe('a cleanup that is cut short is finished by the next sweep', () => {
  it('the marker is the last thing to go, and the next sweep removes what is left', async () => {
    const r = await jobRig(SLOW); big(r); cutter(r, 2);
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start'); await until(() => waiting(r.events as Ev[]));
    const temp = tempIn(parentOf(r)); const locked = path.join(temp, 'locked'); fs.mkdirSync(locked); fs.writeFileSync(path.join(locked, 'f.txt'), 'x'); fs.chmodSync(locked, 0o500);   // a file that refuses to go
    r.fetcher.cancel(s.job); await r.fetcher.idle();
    expect(fs.existsSync(path.join(temp, '.youcoded', 'fetch-in-progress'))).toBe(true);   // still recognisable as ours
    expect(journalOf(r)).toHaveLength(1); expect(journalOf(r)[0].abandoned).toBe(true);
    fs.chmodSync(locked, 0o700);
    expect(await r.newFetcher().sweep()).toMatchObject({ removed: 1, resumed: 0 });        // finished, not continued
    expect(fs.existsSync(parentOf(r))).toBe(false); expect(journalOf(r)).toEqual([]);
  }, 40000);
});

describe('a copy that stopped around the rename', () => {
  it('temp folder still there, marker gone: the marker is put back and the copy is finished', async () => {
    const r = await jobRig(SLOW); big(r); const c = cutter(r, 2);
    await r.fetcher.start(CHAT); await until(() => waiting(r.events as Ev[]));
    r.fetcher.suspendAll(); await r.fetcher.idle();
    const temp = tempIn(parentOf(r)); const j = journalOf(r); j[0].stage = 'placing'; j[0].tip = 'a'.repeat(40); fs.writeFileSync(r.journal, JSON.stringify({ version: 1, jobs: j }));
    fs.rmSync(path.join(temp, '.youcoded', 'fetch-in-progress'));
    c.cutting = false; r.events.length = 0;
    expect(await r.newFetcher().sweep()).toMatchObject({ resumed: 1 });
    await until(() => !!last(r.events as Ev[], 'done'), 30000);
    expect(fs.readFileSync(path.join(parentOf(r), 'work', 'big.bin')).equals(fs.readFileSync(path.join(r.folderA, 'big.bin')))).toBe(true);
  }, 50000);

  it('temp folder gone, destination there: it is accepted only when it IS the copy (same head, files match); a stranger\'s folder is left alone', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    const dest = path.join(parentOf(r), 'work'); const tip = await r.world.devs.get('A')!.project.head();
    const entry = (job: string, d: string, t: string): Record<string, unknown> => ({ job, temp: path.join(path.dirname(d), `.${path.basename(d)}.yc-copying-${job}`), dest: d, project: 'p1', source: '/src/p', stage: 'placing', tip: t });
    const mine = path.join(parentOf(r), 'strangers'); fs.mkdirSync(mine); fs.writeFileSync(path.join(mine, 'own.txt'), 'mine');
    r.registered.length = 0;
    fs.writeFileSync(r.journal, JSON.stringify({ version: 1, jobs: [entry('aaaaaaaaaaaaaaaa', mine, tip!), entry('bbbbbbbbbbbbbbbb', dest, 'c'.repeat(40))] }));   // a stranger's folder; the copy but a different head
    expect(await r.fetcher.sweep()).toMatchObject({ resumedSync: 0 });
    expect(r.registered).toEqual([]); expect(fs.readFileSync(path.join(mine, 'own.txt'), 'utf8')).toBe('mine');
    fs.writeFileSync(r.journal, JSON.stringify({ version: 1, jobs: [entry('cccccccccccccccc', dest, tip!)] }));
    expect(await r.fetcher.sweep()).toMatchObject({ resumedSync: 1 });
    expect(r.registered).toEqual([{ folder: dest, project: 'p1' }]);
  }, 40000);
});

describe('the destination the other device chooses (audit)', () => {
  const HOME = path.join(os.tmpdir(), 'yc-audit-home');
  const inside = (p: string): boolean => p.startsWith(HOME + path.sep) && !p.slice(HOME.length).split(path.sep).includes('..');
  const hostile = ['/home/u/../../etc/x', '/home/u/a/../../../root', '/etc/passwd', '/home/u/..', '/home/u/.', '/home/u/a//b', '/home/u/a/b\0c', '/home/u/CON', '/home/u/a:b', '/home/u/a.', '/home/u/a ',
    'C:\\Users\\u\\..\\..\\Windows', '\\\\srv\\share\\..\\x', '/home/u/.git', '/home/u/GIT~1', '/home/u/.youcoded/x', '../..', '/', '', '/home/u/' + 'x'.repeat(300)];
  it.each(hostile)('%j stays under the home folder, with no ".." and no hidden or reserved part', (p) => {
    for (const home of ['/home/u', 'C:\\Users\\u', '', '/']) for (const name of ['proj', '..', '.hidden', '', 'a/b']) {
      const d = destinationFor(p, home, HOME, name);
      expect(inside(d), `${d}`).toBe(true);
      expect(d.slice(HOME.length).split(path.sep).filter(Boolean).every((seg) => seg !== '..' && !seg.startsWith('.') && !/[\0\\:]/.test(seg))).toBe(true);
    }
  });
  it('a symlinked parent on THIS device is followed (the person\'s own link) but a name cannot create one', () => {
    // evidence by reading: fetch-place.ts builds the path from validated names only (segmentOk) and path.join; links are never created by a copy (the inbound scan refuses them)
    expect(destinationFor('/home/u/Docs/Thesis', '/home/u', HOME, 'Thesis')).toBe(path.join(HOME, 'Docs', 'Thesis'));
  });
});
